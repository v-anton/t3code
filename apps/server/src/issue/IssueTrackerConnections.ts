/**
 * Standalone tracker accounts as Settings manages them. Every account of a tracker on the user's
 * own server has an id and keeps the server it was first connected to; it is never moved.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  IssueTrackerAccountId,
  IssueTrackerConnectionError,
  IssueTrackerKind,
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnectInput,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts";
import type {
  IssueTrackerCredential,
  StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as IssueService from "./IssueService.ts";
import { issueTrackerSecretName } from "./IssueTrackerHostLive.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isSelfHosted = (api: StandaloneIssueTrackerApi) => api.standalone.server !== undefined;

type SavedAccount = IssueTrackerBindings.IssueTrackerAccountRecord;

/**
 * The row `trackers` carries for a tracker: a hosted tracker's first account, which has no id
 * (`Legacy`); a self-hosted tracker's oldest saved account (`Saved`); or, before a self-hosted
 * tracker has any account, a disconnected placeholder (`Unsaved`).
 */
type LeadAccount =
  | { readonly _tag: "Legacy" }
  | { readonly _tag: "Saved"; readonly account: SavedAccount }
  | { readonly _tag: "Unsaved" };

/**
 * What a client that predates self-hosted trackers can show: their connections need a server
 * field it does not draw, and their bindings point at accounts it does not list.
 */
export function withoutSelfHostedIssueTrackers(
  list: IssueTrackerConnectionList,
): IssueTrackerConnectionList {
  const hosted = (connection: IssueTrackerConnection) => connection.server === undefined;
  const selfHosted = new Set(
    [...list.trackers, ...(list.accounts ?? [])]
      .filter((connection) => !hosted(connection))
      .map((connection) => connection.tracker),
  );
  const keep = (bindings: IssueTrackerConnectionList["bindings"]) =>
    Object.fromEntries(
      Object.entries(bindings).filter(([, binding]) => !selfHosted.has(binding.tracker)),
    );
  return {
    trackers: list.trackers.filter(hosted),
    ...(list.accounts === undefined ? {} : { accounts: list.accounts.filter(hosted) }),
    bindings: keep(list.bindings),
    ...(list.accountBindings === undefined ? {} : { accountBindings: keep(list.accountBindings) }),
  };
}

export class IssueTrackerConnections extends Context.Service<
  IssueTrackerConnections,
  {
    /** Every standalone tracker account, each probed against its stored credential, and the bindings. */
    readonly list: Effect.Effect<IssueTrackerConnectionList, IssueTrackerConnectionError>;
    /**
     * Vets the credential with the tracker and stores it only when the tracker accepts it. A null
     * token removes the stored one and unbinds every project that pointed at the account.
     */
    readonly connect: (
      input: IssueTrackerConnectInput,
    ) => Effect.Effect<IssueTrackerConnection, IssueTrackerConnectionError>;
    /** Binds a project to one of an account's scopes, or unbinds it with a null binding. */
    readonly bindProject: (
      input: IssueTrackerBindProjectInput,
    ) => Effect.Effect<void, IssueTrackerConnectionError>;
  }
>()("t3/issue/IssueTrackerConnections") {}

const make = Effect.gen(function* () {
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  // Account checks, credential writes, and removals run one at a time, so a removal cannot land
  // between a check and the write that relied on it.
  const accountLock = yield* Semaphore.make(1);
  const random = yield* SecureRandom.SecureRandom;

  const requireTracker = (
    tracker: IssueTrackerKind,
  ): Effect.Effect<StandaloneIssueTrackerApi, IssueTrackerConnectionError> => {
    const found = registry.standalone.find((api) => api.kind === tracker);
    return found === undefined
      ? Effect.fail(
          new IssueTrackerConnectionError({
            tracker,
            reason: "unknown-tracker",
            detail: "This server has no such issue tracker.",
          }),
        )
      : Effect.succeed(found);
  };

  /** The kind an error about no tracker in particular is filed under. */
  const anyTracker = registry.standalone[0]?.kind ?? IssueTrackerKind.make("none");

  const secretFailure = (tracker: IssueTrackerKind, detail: string) => (cause: unknown) =>
    new IssueTrackerConnectionError({ tracker, reason: "failed", detail, cause });

  const accountFields = (accountId: IssueTrackerAccountId | null) =>
    accountId === null ? {} : { accountId };

  /** The server a connection names, and the host its issues are filed under. */
  const serverFields = (api: StandaloneIssueTrackerApi, serverUrl: string | undefined) => {
    const server = serverUrl === undefined ? null : (api.normalizeServerUrl?.(serverUrl) ?? null);
    return server === null ? {} : { host: server.host, serverUrl: server.serverUrl };
  };

  const disconnected = (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
  ): IssueTrackerConnection => ({
    ...api.standalone,
    ...accountFields(accountId),
    connected: false,
    account: null,
    detail: null,
    scopes: [],
  });

  const notSaved = (tracker: IssueTrackerKind) =>
    new IssueTrackerConnectionError({
      tracker,
      reason: "failed",
      detail: "This account is not saved on the server.",
    });

  const requireAccount = Effect.fn("IssueTrackerConnections.requireAccount")(function* (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | undefined,
  ) {
    if (accountId === undefined) {
      // A self-hosted account always has an id; only a hosted tracker's first account has none.
      return isSelfHosted(api) ? yield* notSaved(api.kind) : null;
    }
    const saved = yield* bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(api.kind, "The saved accounts could not be read.")),
    );
    if (saved.some((account) => account.tracker === api.kind && account.accountId === accountId))
      return accountId;
    return yield* notSaved(api.kind);
  });

  /** The tracker's view of a stored credential; a refusal is status, not a failure. */
  const status = (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
    credential: IssueTrackerCredential,
  ) =>
    api.probeCredential(credential).pipe(
      Effect.map((probe): IssueTrackerConnection => ({
        ...api.standalone,
        ...accountFields(accountId),
        ...serverFields(api, credential.serverUrl),
        connected: true,
        account: probe.account,
        detail: null,
        ...(probe.workspace === undefined ? {} : { workspace: probe.workspace }),
        scopes: probe.scopes,
      })),
      Effect.catch((error) =>
        Effect.succeed<IssueTrackerConnection>({
          ...api.standalone,
          ...accountFields(accountId),
          ...serverFields(api, credential.serverUrl),
          connected: true,
          account: null,
          detail: IssueService.trackerDetail(error),
          scopes: [],
        }),
      ),
    );

  const current = (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
    serverUrl?: string,
  ) =>
    secrets.get(issueTrackerSecretName(api.kind, accountId)).pipe(
      Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")),
      Effect.flatMap((stored) =>
        Option.isNone(stored)
          ? Effect.succeed({ ...disconnected(api, accountId), ...serverFields(api, serverUrl) })
          : status(api, accountId, { token: decoder.decode(stored.value), serverUrl }),
      ),
    );

  /**
   * A hosted tracker lists its first account, which has no id, then the added ones. A self-hosted
   * tracker has only accounts with ids: the oldest leads, or a disconnected placeholder stands in.
   */
  const accountsOf = (
    api: StandaloneIssueTrackerApi,
    saved: ReadonlyArray<IssueTrackerBindings.IssueTrackerAccountRecord>,
  ): { readonly lead: LeadAccount; readonly added: ReadonlyArray<SavedAccount> } => {
    const own = saved.filter((account) => account.tracker === api.kind);
    if (!isSelfHosted(api)) return { lead: { _tag: "Legacy" }, added: own };
    const [first, ...rest] = own;
    return {
      lead: first === undefined ? { _tag: "Unsaved" } : { _tag: "Saved", account: first },
      added: rest,
    };
  };

  const list: IssueTrackerConnections["Service"]["list"] = Effect.all({
    saved: bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(anyTracker, "The saved accounts could not be read.")),
    ),
    bindings: bindings.list().pipe(
      // No single tracker is at fault; the first registered one carries the report.
      Effect.mapError(secretFailure(anyTracker, "The project bindings could not be read.")),
    ),
  }).pipe(
    Effect.flatMap(({ saved, bindings: bound }) =>
      Effect.all({
        trackers: Effect.forEach(
          registry.standalone,
          (api) => {
            const { lead } = accountsOf(api, saved);
            switch (lead._tag) {
              case "Legacy":
                return current(api, null);
              case "Saved":
                return current(api, lead.account.accountId, lead.account.serverUrl);
              case "Unsaved":
                return Effect.succeed(disconnected(api, null));
            }
          },
          { concurrency: 4 },
        ),
        accounts: Effect.forEach(
          registry.standalone.flatMap((api) =>
            accountsOf(api, saved).added.map((account) => ({ api, account })),
          ),
          ({ api, account }) => current(api, account.accountId, account.serverUrl),
          { concurrency: 4 },
        ),
        bindings: Effect.succeed(
          [...bound].map(
            ([projectId, { serverUrl: _, ...binding }]) => [projectId, binding] as const,
          ),
        ),
      }),
    ),
    Effect.map(({ trackers, accounts, bindings: all }) => ({
      trackers,
      accounts,
      bindings: Object.fromEntries(all.filter(([, binding]) => binding.accountId === undefined)),
      accountBindings: Object.fromEntries(
        all.filter(([, binding]) => binding.accountId !== undefined),
      ),
    })),
  );

  const disconnect = Effect.fn("IssueTrackerConnections.disconnect")(function* (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
  ) {
    yield* secrets
      .remove(issueTrackerSecretName(api.kind, accountId))
      .pipe(Effect.mapError(secretFailure(api.kind, "The credential could not be removed.")));
    // Bindings to an account nobody is signed into would only produce errors in every listing.
    yield* bindings
      .removeAccount({ tracker: api.kind, accountId })
      .pipe(Effect.mapError(secretFailure(api.kind, "The project bindings could not be cleared.")));
    return disconnected(api, accountId);
  });

  /**
   * Whether another of the tracker's accounts already holds this exact credential on this server:
   * the same token on two servers is two accounts.
   */
  const heldElsewhere = Effect.fn("IssueTrackerConnections.heldElsewhere")(function* (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
    credential: IssueTrackerCredential,
  ) {
    const saved = yield* bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(api.kind, "The saved accounts could not be read.")),
    );
    const others: ReadonlyArray<{
      readonly accountId: IssueTrackerAccountId | null;
      readonly serverUrl: string | undefined;
    }> = [
      { accountId: null, serverUrl: undefined },
      ...saved
        .filter((account) => account.tracker === api.kind)
        .map((account) => ({ accountId: account.accountId, serverUrl: account.serverUrl })),
    ].filter((other) => other.accountId !== accountId);
    for (const other of others) {
      if (other.serverUrl !== credential.serverUrl) continue;
      const stored = yield* secrets
        .get(issueTrackerSecretName(api.kind, other.accountId))
        .pipe(Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")));
      if (Option.isSome(stored) && decoder.decode(stored.value) === credential.token) return true;
    }
    return false;
  });

  /**
   * The server a credential is vetted and saved against. A new self-hosted account names it; an
   * existing one keeps the server it was connected to, so a replacement token may leave it out and
   * a different one is refused: its bindings and linked threads belong to the old server.
   */
  const serverFor = Effect.fn("IssueTrackerConnections.serverFor")(function* (
    api: StandaloneIssueTrackerApi,
    input: IssueTrackerConnectInput,
    isNew: boolean,
  ) {
    if (!isSelfHosted(api)) return undefined;
    const fail = (detail: string) =>
      new IssueTrackerConnectionError({ tracker: api.kind, reason: "failed", detail });
    const typed =
      input.serverUrl === undefined
        ? undefined
        : (api.normalizeServerUrl?.(input.serverUrl) ?? null);
    if (typed === null) {
      return yield* fail(
        "The server URL must be an http or https address, such as the one in the placeholder.",
      );
    }
    if (isNew) {
      return typed === undefined
        ? yield* fail("A new account needs a server URL.")
        : typed.serverUrl;
    }
    if (input.accountId === undefined) return yield* notSaved(api.kind);
    const account = yield* bindings
      .getAccount({ tracker: api.kind, accountId: input.accountId })
      .pipe(Effect.mapError(secretFailure(api.kind, "The saved accounts could not be read.")));
    if (Option.isNone(account)) return yield* notSaved(api.kind);
    const stored = account.value.serverUrl;
    if (stored === undefined) {
      return yield* fail("This account has no server saved. Disconnect it and connect again.");
    }
    if (typed !== undefined && typed.serverUrl !== stored) {
      return yield* fail(
        `This account is connected to ${stored}. Disconnect it, or add another account, to use a different server.`,
      );
    }
    return stored;
  });

  const connect: IssueTrackerConnections["Service"]["connect"] = Effect.fn(
    "IssueTrackerConnections.connect",
  )(function* (input) {
    const api = yield* requireTracker(input.tracker);
    const addAccount = input.addAccount === true;
    const token = input.token;
    if (token === null) {
      if (addAccount) {
        return yield* new IssueTrackerConnectionError({
          tracker: input.tracker,
          reason: "failed",
          detail: "A new account needs a credential.",
        });
      }
      return yield* accountLock.withPermits(1)(
        Effect.flatMap(requireAccount(api, input.accountId), (existing) =>
          disconnect(api, existing),
        ),
      );
    }
    // A self-hosted tracker has no account to replace until its first is saved.
    const isNew = addAccount || (isSelfHosted(api) && input.accountId === undefined);
    const serverUrl = yield* serverFor(api, input, isNew);
    const credential: IssueTrackerCredential = { token, serverUrl };
    // The tracker is asked before the lock, so a slow probe never holds up other settings.
    const probed = yield* api.probeCredential(credential).pipe(
      Effect.mapError(
        (error) =>
          new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: error.reason === "unauthenticated" ? "rejected" : "failed",
            detail: IssueService.trackerDetail(error),
            cause: error,
          }),
      ),
    );
    const accountId = yield* accountLock.withPermits(1)(
      Effect.gen(function* () {
        const accountId = isNew
          ? IssueTrackerAccountId.make(
              yield* random
                .uuidV4()
                .pipe(
                  Effect.mapError(secretFailure(api.kind, "The account could not be created.")),
                ),
            )
          : yield* requireAccount(api, input.accountId);
        if (yield* heldElsewhere(api, accountId, credential)) {
          return yield* new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: "failed",
            detail: "This credential is already connected as another account.",
          });
        }
        yield* secrets
          .set(issueTrackerSecretName(api.kind, accountId), encoder.encode(token))
          .pipe(Effect.mapError(secretFailure(api.kind, "The credential could not be stored.")));
        if (isNew && accountId !== null) {
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          yield* bindings.addAccount({ tracker: api.kind, accountId, serverUrl, createdAt }).pipe(
            Effect.tapError(() =>
              Effect.ignore(secrets.remove(issueTrackerSecretName(api.kind, accountId))),
            ),
            Effect.mapError(secretFailure(api.kind, "The account could not be saved.")),
          );
        }
        return accountId;
      }),
    );
    return {
      ...api.standalone,
      ...accountFields(accountId),
      ...serverFields(api, serverUrl),
      connected: true,
      account: probed.account,
      detail: null,
      ...(probed.workspace === undefined ? {} : { workspace: probed.workspace }),
      scopes: probed.scopes,
    };
  });

  const bindProject: IssueTrackerConnections["Service"]["bindProject"] = Effect.fn(
    "IssueTrackerConnections.bindProject",
  )(function* (input) {
    if (input.binding === null) {
      // Older clients cannot see a project bound with an added account and offer it as unbound;
      // an unbind that does not name the binding's account leaves it alone.
      const current = (yield* bindings
        .list(input.projectId)
        .pipe(
          Effect.mapError(secretFailure(anyTracker, "The project bindings could not be read.")),
        )).get(input.projectId);
      if (current !== undefined && current.accountId !== input.accountId) return;
    } else {
      yield* requireAccount(yield* requireTracker(input.binding.tracker), input.binding.accountId);
    }
    // Unbinding names no tracker; the first registered one carries any report.
    const tracker = input.binding?.tracker ?? anyTracker;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* bindings
      .set({ projectId: input.projectId, binding: input.binding, updatedAt })
      .pipe(Effect.mapError(secretFailure(tracker, "The project binding could not be saved.")));
  }, accountLock.withPermits(1));

  return IssueTrackerConnections.of({ list, connect, bindProject });
});

export const layer = Layer.effect(IssueTrackerConnections, make);
