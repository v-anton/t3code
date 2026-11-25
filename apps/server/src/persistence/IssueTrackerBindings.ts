import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  IssueTrackerProjectBinding,
  ProjectId,
} from "@t3tools/contracts";

import {
  PersistenceDecodeError,
  PersistenceSqlError,
  type IssueTrackerBindingsRepositoryError,
} from "./Errors.ts";

const BindingRow = Schema.Struct({
  projectId: ProjectId,
  tracker: IssueTrackerKind,
  accountId: Schema.NullOr(IssueTrackerAccountId),
  scope: Schema.String,
  additionalScopes: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const BindingWithServerRow = Schema.Struct({
  ...BindingRow.fields,
  serverUrl: Schema.NullOr(Schema.String),
});

const AccountRow = Schema.Struct({
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId,
  serverUrl: Schema.NullOr(Schema.String),
});

/** An added account of a standalone tracker; `serverUrl` is set for one on the user's own server. */
export interface IssueTrackerAccountRecord {
  readonly tracker: IssueTrackerKind;
  readonly accountId: IssueTrackerAccountId;
  readonly serverUrl?: string;
}

/** A project's binding, with the server its account was connected to where it has one. */
export type StoredIssueTrackerBinding = IssueTrackerProjectBinding & {
  readonly serverUrl?: string;
};

const toAccountRecord = ({
  serverUrl,
  ...account
}: typeof AccountRow.Type): IssueTrackerAccountRecord => ({
  ...account,
  ...(serverUrl === null ? {} : { serverUrl }),
});

/**
 * Which standalone issue tracker scopes each project reads beside its git host's own issues. A
 * project is bound to one tracker at most, and only while it has a row.
 */
export class IssueTrackerBindingsRepository extends Context.Service<
  IssueTrackerBindingsRepository,
  {
    readonly list: (
      projectId?: ProjectId,
    ) => Effect.Effect<
      ReadonlyMap<ProjectId, StoredIssueTrackerBinding>,
      IssueTrackerBindingsRepositoryError
    >;
    /** Null unbinds. */
    readonly set: (input: {
      readonly projectId: ProjectId;
      readonly binding: IssueTrackerProjectBinding | null;
      /** When the binding was saved, as an ISO instant. */
      readonly updatedAt: string;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
    /**
     * Unbinds every project that pointed at one account, when its credential is removed, and
     * forgets an added account. A null account is the tracker's first, which has no row.
     */
    readonly removeAccount: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId | null;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
    /** The saved accounts of every tracker, oldest first. */
    readonly listAccounts: Effect.Effect<
      ReadonlyArray<IssueTrackerAccountRecord>,
      IssueTrackerBindingsRepositoryError
    >;
    readonly getAccount: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId;
    }) => Effect.Effect<
      Option.Option<IssueTrackerAccountRecord>,
      IssueTrackerBindingsRepositoryError
    >;
    readonly addAccount: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId;
      /** The server a self-hosted tracker's account is connected to. */
      readonly serverUrl?: string | undefined;
      /** When the account was added, as an ISO instant. */
      readonly createdAt: string;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
  }
>()("t3/persistence/IssueTrackerBindings/IssueTrackerBindingsRepository") {}

const encodeAdditionalScopes = Schema.encodeEffect(BindingRow.fields.additionalScopes);

function toSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): IssueTrackerBindingsRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(decodeOperation, cause)
      : new PersistenceSqlError({ operation: sqlOperation, cause });
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const select = sql`
    SELECT b.project_id AS "projectId", b.tracker AS "tracker", b.account_id AS "accountId",
      b.scope AS "scope", b.additional_scopes AS "additionalScopes",
      a.server_url AS "serverUrl"
    FROM issue_tracker_bindings b
    LEFT JOIN issue_tracker_accounts a ON a.tracker = b.tracker AND a.account_id = b.account_id
  `;
  const listRows = SqlSchema.findAll({
    Request: Schema.UndefinedOr(ProjectId),
    Result: BindingWithServerRow,
    execute: (projectId) =>
      projectId === undefined ? select : sql`${select} WHERE b.project_id = ${projectId}`,
  });

  const listAccountRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AccountRow,
    execute: () =>
      sql`
        SELECT tracker AS "tracker", account_id AS "accountId", server_url AS "serverUrl"
        FROM issue_tracker_accounts
        ORDER BY created_at, account_id
      `,
  });

  const getAccountRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ tracker: IssueTrackerKind, accountId: IssueTrackerAccountId }),
    Result: AccountRow,
    execute: ({ tracker, accountId }) =>
      sql`
        SELECT tracker AS "tracker", account_id AS "accountId", server_url AS "serverUrl"
        FROM issue_tracker_accounts
        WHERE tracker = ${tracker} AND account_id = ${accountId}
      `,
  });

  return IssueTrackerBindingsRepository.of({
    list: Effect.fn("IssueTrackerBindingsRepository.list")((projectId?: ProjectId) =>
      listRows(projectId).pipe(
        Effect.map(
          (rows) =>
            new Map(
              rows.map(
                ({ projectId, accountId, additionalScopes, serverUrl, ...binding }) =>
                  [
                    projectId,
                    {
                      ...binding,
                      ...(accountId === null ? {} : { accountId }),
                      ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
                      ...(serverUrl === null ? {} : { serverUrl }),
                    },
                  ] as const,
              ),
            ),
        ),
        Effect.mapError(toSqlOrDecodeError("listIssueTrackerBindings", "IssueTrackerBinding")),
      ),
    ),
    set: Effect.fn("IssueTrackerBindingsRepository.set")(
      function* (input) {
        if (input.binding === null) {
          yield* sql`DELETE FROM issue_tracker_bindings WHERE project_id = ${input.projectId}`;
          return;
        }
        const additionalScopes = yield* encodeAdditionalScopes(
          input.binding.additionalScopes ?? [],
        );
        yield* sql`
              INSERT INTO issue_tracker_bindings (project_id, tracker, account_id, scope, additional_scopes, updated_at)
              VALUES (
                ${input.projectId}, ${input.binding.tracker}, ${input.binding.accountId ?? null},
                ${input.binding.scope}, ${additionalScopes}, ${input.updatedAt}
              )
              ON CONFLICT (project_id)
              DO UPDATE SET tracker = excluded.tracker, account_id = excluded.account_id,
                scope = excluded.scope, additional_scopes = excluded.additional_scopes,
                updated_at = excluded.updated_at
            `;
      },
      Effect.mapError(toSqlOrDecodeError("setIssueTrackerBinding", "IssueTrackerBinding")),
    ),
    removeAccount: Effect.fn("IssueTrackerBindingsRepository.removeAccount")(
      function* ({ tracker, accountId }) {
        yield* sql.withTransaction(
          accountId === null
            ? sql`DELETE FROM issue_tracker_bindings WHERE tracker = ${tracker} AND account_id IS NULL`
            : Effect.andThen(
                sql`DELETE FROM issue_tracker_bindings WHERE tracker = ${tracker} AND account_id = ${accountId}`,
                sql`DELETE FROM issue_tracker_accounts WHERE tracker = ${tracker} AND account_id = ${accountId}`,
              ),
        );
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "removeIssueTrackerAccount", cause }),
      ),
    ),
    listAccounts: listAccountRows(undefined).pipe(
      Effect.map((rows) => rows.map(toAccountRecord)),
      Effect.mapError(toSqlOrDecodeError("listIssueTrackerAccounts", "IssueTrackerAccount")),
    ),
    getAccount: Effect.fn("IssueTrackerBindingsRepository.getAccount")(
      function* (input) {
        return Option.map(yield* getAccountRow(input), toAccountRecord);
      },
      Effect.mapError(toSqlOrDecodeError("getIssueTrackerAccount", "IssueTrackerAccount")),
    ),
    addAccount: Effect.fn("IssueTrackerBindingsRepository.addAccount")(
      function* (input) {
        yield* sql`
          INSERT INTO issue_tracker_accounts (tracker, account_id, server_url, created_at)
          VALUES (${input.tracker}, ${input.accountId}, ${input.serverUrl ?? null}, ${input.createdAt})
        `;
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "addIssueTrackerAccount", cause }),
      ),
    ),
  });
});

export const layer = Layer.effect(IssueTrackerBindingsRepository, make);
