import { assert, it } from "@effect/vitest";
import { IssueTrackerAccountId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as IssueTrackerBindings from "../IssueTrackerBindings.ts";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "120_IssueTrackerAccountServerUrl",
  (it) => {
    it.effect(
      "keeps accounts saved before it without a server and joins one onto its bindings",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 119 });
          yield* sql`INSERT INTO issue_tracker_accounts VALUES ('linear', 'home', '2026-11-20')`;
          yield* sql`
          INSERT INTO issue_tracker_bindings (project_id, tracker, account_id, scope, updated_at)
          VALUES ('notes', 'linear', 'home', 'ENG', '2026-11-20')
        `;
          yield* runMigrations();
          const repository = yield* IssueTrackerBindings.IssueTrackerBindingsRepository.pipe(
            Effect.provide(IssueTrackerBindings.layer),
          );
          const linear = IssueTrackerKind.make("linear");
          const jira = IssueTrackerKind.make("jira");
          const home = IssueTrackerAccountId.make("home");
          const work = IssueTrackerAccountId.make("work");
          assert.deepStrictEqual(yield* repository.listAccounts, [
            { tracker: linear, accountId: home },
          ]);

          yield* repository.addAccount({
            tracker: jira,
            accountId: work,
            serverUrl: "https://jira.corp/Jira",
            createdAt: "2026-11-21",
          });
          assert.deepStrictEqual(
            yield* repository.getAccount({ tracker: jira, accountId: work }),
            Option.some({
              tracker: jira,
              accountId: work,
              serverUrl: "https://jira.corp/Jira",
            }),
          );
          assert.isTrue(
            Option.isNone(yield* repository.getAccount({ tracker: jira, accountId: home })),
          );

          const bound = { tracker: jira, accountId: work, scope: "PROJ" };
          yield* repository.set({
            projectId: ProjectId.make("web"),
            binding: bound,
            updatedAt: "2026-11-21",
          });
          const bindings = yield* repository.list();
          assert.deepStrictEqual(bindings.get(ProjectId.make("web")), {
            ...bound,
            serverUrl: "https://jira.corp/Jira",
          });
          assert.deepStrictEqual(bindings.get(ProjectId.make("notes")), {
            tracker: linear,
            accountId: home,
            scope: "ENG",
          });

          yield* repository.removeAccount({ tracker: jira, accountId: work });
          assert.isFalse((yield* repository.list()).has(ProjectId.make("web")));
          assert.isTrue(
            Option.isNone(yield* repository.getAccount({ tracker: jira, accountId: work })),
          );
        }),
    );
  },
);
