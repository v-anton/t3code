import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { IssueTrackerAccountId, IssueTrackerKind, type ProjectId } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const LINEAR = IssueTrackerKind.make("linear");
const JIRA = IssueTrackerKind.make("jira");

function layerFor(
  tracker: StandaloneIssueTrackerApi,
  secrets: Map<string, string>,
  nextByte: () => number,
) {
  return IssueTrackerConnections.layer.pipe(
    Layer.provideMerge(IssueTrackerBindings.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        Layer.succeed(
          IssueTrackerRegistry.IssueTrackerRegistry,
          IssueTrackerRegistry.fromTrackers([tracker]),
        ),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: (name) =>
            Effect.succeed(
              Option.map(Option.fromNullishOr(secrets.get(name)), (value) =>
                new TextEncoder().encode(value),
              ),
            ),
          set: (name, value) =>
            Effect.sync(() => void secrets.set(name, new TextDecoder().decode(value))),
          remove: (name) => Effect.sync(() => void secrets.delete(name)),
        }),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(nextByte())),
        ),
      ),
    ),
  );
}

/** A tracker on the user's own server: its accounts name a server, and only `https://` ones pass. */
const selfHostedTracker = {
  kind: JIRA,
  standalone: {
    tracker: JIRA,
    displayName: "Jira",
    host: null,
    scopeNoun: "project",
    server: { label: "Server URL", placeholder: "https://jira.example.com" },
    credential: { label: "Personal access token", helpUrl: null },
  },
  normalizeServerUrl: (raw: string) => {
    const url = URL.canParse(raw) ? new URL(raw) : null;
    return url === null || url.protocol !== "https:"
      ? null
      : {
          serverUrl: `https://${url.host}${url.pathname.replace(/\/$/, "")}`,
          host: `${url.host}${url.pathname.replace(/\/$/, "")}`.toLowerCase(),
        };
  },
  probeCredential: ({ token, serverUrl }: { token: string; serverUrl?: string }) =>
    Effect.succeed({
      account: `${token}@${serverUrl}`,
      scopes: [{ key: "PROJ", name: "Project" }],
    }),
} as unknown as StandaloneIssueTrackerApi;

describe("IssueTrackerConnections", () => {
  it.effect("keeps each account's key and bindings apart, and no key past its account", () => {
    const secrets = new Map<string, string>();
    const probing = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    let random = 0;
    const tracker = {
      kind: LINEAR,
      standalone: { tracker: LINEAR, host: "linear.app" },
      probeCredential: ({ token }: { readonly token: string }) =>
        token === "bad"
          ? Effect.fail(
              new IssueTrackerError({
                tracker: LINEAR,
                operation: "viewer",
                reason: "unauthenticated",
                detail: "Linear refused the key.",
              }),
            )
          : Effect.as(
              token === "slow"
                ? Effect.andThen(Deferred.succeed(probing, undefined), Deferred.await(released))
                : Effect.void,
              { account: `user-${token}`, scopes: [] },
            ),
    } as unknown as StandaloneIssueTrackerApi;
    const layer = layerFor(tracker, secrets, () => ++random);
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* connections.connect({ tracker: LINEAR, token: "work" });
      const { accountId } = yield* connections.connect({
        tracker: LINEAR,
        token: "home",
        addAccount: true,
      });

      // The first account keeps the name it was saved under before accounts existed.
      expect(Object.fromEntries(secrets)).toEqual({
        "issue-tracker-bGluZWFy-token": "work",
        [`issue-tracker-bGluZWFy-account-${accountId}-token`]: "home",
      });
      yield* connections.bindProject({
        projectId: "work" as ProjectId,
        binding: { tracker: LINEAR, scope: "ENG" },
      });
      yield* connections.bindProject({
        projectId: "home" as ProjectId,
        binding: { tracker: LINEAR, accountId, scope: "ENG" },
      });
      // Older clients read `bindings` as the first account's, so the second one's are apart.
      expect(yield* connections.list).toMatchObject({
        trackers: [{ connected: true, account: "user-work" }],
        accounts: [{ accountId, account: "user-home" }],
        bindings: { work: { tracker: LINEAR, scope: "ENG" } },
        accountBindings: { home: { tracker: LINEAR, accountId, scope: "ENG" } },
      });
      // An older client offers the added account's project as unbound; its unbind leaves it.
      yield* connections.bindProject({ projectId: "home" as ProjectId, binding: null });
      expect((yield* connections.list).accountBindings).toHaveProperty("home");
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "bad", addAccount: true }));
      expect(
        yield* Effect.flip(
          connections.connect({ tracker: LINEAR, token: "home", addAccount: true }),
        ),
      ).toMatchObject({ detail: "This credential is already connected as another account." });
      expect(secrets.size).toBe(2);

      // A removal does not wait on a replacement key's probe, and the replacement then finds its
      // account gone instead of storing a key for it.
      const replacing = yield* connections
        .connect({ tracker: LINEAR, accountId, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, accountId, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacing))).toMatchObject({
        detail: "This account is not saved on the server.",
      });
      expect([...secrets.keys()]).toEqual(["issue-tracker-bGluZWFy-token"]);
      const after = yield* connections.list;
      expect([after.accounts, after.accountBindings]).toEqual([[], {}]);
      expect(
        yield* Effect.flip(
          connections.bindProject({
            projectId: "home" as ProjectId,
            binding: { tracker: LINEAR, accountId, scope: "ENG" },
          }),
        ),
      ).toMatchObject({ detail: "This account is not saved on the server." });

      // An account that cannot be saved takes its new key with it.
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_accounts`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "home", addAccount: true }));
      expect(secrets.size).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "keeps a self-hosted account on its server, and tells a token held on another apart",
    () => {
      const secrets = new Map<string, string>();
      let random = 0;
      return Effect.gen(function* () {
        const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
        const sql = yield* SqlClient.SqlClient;
        const placeholder = (yield* connections.list).trackers[0];
        expect(placeholder).toMatchObject({ connected: false, host: null });
        expect(placeholder).not.toHaveProperty("accountId");

        // No server, or one that is not https, is refused before any token is tried.
        expect(
          yield* Effect.flip(connections.connect({ tracker: JIRA, token: "pat" })),
        ).toMatchObject({ detail: "A new account needs a server URL." });
        expect(
          yield* Effect.flip(
            connections.connect({ tracker: JIRA, token: "pat", serverUrl: "http://jira.corp" }),
          ),
        ).toMatchObject({ reason: "failed" });

        const first = yield* connections.connect({
          tracker: JIRA,
          token: "pat",
          serverUrl: "https://Jira.Corp/jira/",
        });
        // Every self-hosted account has an id, a row holding its server, and the bare token.
        expect(first).toMatchObject({
          host: "jira.corp/jira",
          serverUrl: "https://jira.corp/jira",
          account: "pat@https://jira.corp/jira",
        });
        const accountId = first.accountId!;
        expect([...secrets]).toEqual([[`issue-tracker-amlyYQ-account-${accountId}-token`, "pat"]]);

        // The account is the lead row, and its bindings are the account's, never the first account's.
        yield* connections.bindProject({
          projectId: "web" as ProjectId,
          binding: { tracker: JIRA, accountId, scope: "PROJ" },
        });
        const listed = yield* connections.list;
        expect(listed.trackers).toMatchObject([{ accountId, host: "jira.corp/jira" }]);
        expect(listed.accounts).toEqual([]);
        expect(listed.bindings).toEqual({});
        expect(listed.accountBindings).toEqual({
          web: { tracker: JIRA, accountId, scope: "PROJ" },
        });
        expect(
          yield* Effect.flip(
            connections.bindProject({
              projectId: "web" as ProjectId,
              binding: { tracker: JIRA, scope: "PROJ" },
            }),
          ),
        ).toMatchObject({ detail: "This account is not saved on the server." });

        // A rotated token needs no URL, and keeps its server.
        expect(
          yield* connections.connect({ tracker: JIRA, accountId, token: "rotated" }),
        ).toMatchObject({
          serverUrl: "https://jira.corp/jira",
          account: "rotated@https://jira.corp/jira",
        });
        expect(secrets.get(`issue-tracker-amlyYQ-account-${accountId}-token`)).toBe("rotated");
        // The same server spelled differently is the same server.
        yield* connections.connect({
          tracker: JIRA,
          accountId,
          token: "rotated",
          serverUrl: "https://JIRA.corp/jira",
        });

        // Another server would strand the account's bindings and linked threads.
        expect(
          yield* Effect.flip(
            connections.connect({
              tracker: JIRA,
              accountId,
              token: "rotated",
              serverUrl: "https://jira.corp",
            }),
          ),
        ).toMatchObject({
          detail:
            "This account is connected to https://jira.corp/jira. Disconnect it, or add another account, to use a different server.",
        });
        expect((yield* connections.list).accountBindings).toHaveProperty("web");

        // One token on another server is another account; on the same server it is a duplicate.
        const second = yield* connections.connect({
          tracker: JIRA,
          token: "rotated",
          serverUrl: "https://other.corp",
          addAccount: true,
        });
        expect(second.accountId).not.toBe(accountId);
        expect(
          yield* Effect.flip(
            connections.connect({
              tracker: JIRA,
              token: "rotated",
              serverUrl: "https://jira.corp/jira",
              addAccount: true,
            }),
          ),
        ).toMatchObject({ detail: "This credential is already connected as another account." });
        expect((yield* connections.list).accounts).toMatchObject([
          { accountId: second.accountId, host: "other.corp" },
        ]);

        // Disconnecting the lead promotes the next account and clears the lead's bindings.
        yield* connections.connect({ tracker: JIRA, accountId, token: null });
        const after = yield* connections.list;
        expect(after.trackers).toMatchObject([{ accountId: second.accountId }]);
        expect([after.accounts, after.accountBindings]).toEqual([[], {}]);
        expect(yield* sql`SELECT server_url FROM issue_tracker_accounts`).toEqual([
          { server_url: "https://other.corp" },
        ]);
      }).pipe(Effect.provide(layerFor(selfHostedTracker, secrets, () => ++random)));
    },
  );

  it("leaves self-hosted trackers out for a client that does not know them", () => {
    const hosted = { ...selfHostedTracker.standalone, host: "linear.app", server: undefined };
    const connection = (tracker: StandaloneIssueTrackerApi["standalone"]) => ({
      ...tracker,
      connected: false,
      account: null,
      detail: null,
      scopes: [],
    });
    const jiraBinding = {
      tracker: JIRA,
      accountId: IssueTrackerAccountId.make("a"),
      scope: "PROJ",
    };
    const filtered = IssueTrackerConnections.withoutSelfHostedIssueTrackers({
      trackers: [connection(hosted), connection(selfHostedTracker.standalone)],
      accounts: [connection(selfHostedTracker.standalone)],
      bindings: { ["web" as ProjectId]: { tracker: LINEAR, scope: "ENG" } },
      accountBindings: { ["api" as ProjectId]: jiraBinding },
    });
    expect(filtered.trackers).toHaveLength(1);
    expect(filtered.accounts).toEqual([]);
    expect(filtered.bindings).toHaveProperty("web");
    expect(filtered.accountBindings).toEqual({});
  });
});
