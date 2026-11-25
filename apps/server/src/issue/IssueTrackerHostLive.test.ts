import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IssueTrackerHostLive from "./IssueTrackerHostLive.ts";

const LINEAR = IssueTrackerKind.make("linear");
const JIRA = IssueTrackerKind.make("jira");
const ACCOUNT = IssueTrackerAccountId.make("a1");

describe("IssueTrackerHostLive", () => {
  it.effect(
    "hands a tracker the token of the account it is called as, with that account's server",
    () => {
      const secrets = new Map([
        [IssueTrackerHostLive.issueTrackerSecretName(LINEAR), "legacy"],
        [IssueTrackerHostLive.issueTrackerSecretName(JIRA, ACCOUNT), "pat"],
      ]);
      const layer = IssueTrackerHostLive.layer.pipe(
        Layer.provideMerge(IssueTrackerBindings.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: (name) =>
                Effect.succeed(
                  Option.map(Option.fromNullishOr(secrets.get(name)), (value) =>
                    new TextEncoder().encode(value),
                  ),
                ),
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        const host = yield* IssueTrackerHost.IssueTrackerHost;
        const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        yield* bindings.addAccount({
          tracker: JIRA,
          accountId: ACCOUNT,
          serverUrl: "https://jira.corp/jira",
          createdAt: "2026-07-01T00:00:00.000Z",
        });

        // The first account has no id, and no server of its own.
        expect(yield* host.credentials.get(LINEAR)).toEqual(
          Option.some({ token: "legacy", serverUrl: undefined }),
        );
        expect(
          yield* host.credentials
            .get(JIRA)
            .pipe(Effect.provideService(IssueTrackerHost.IssueTrackerAccount, ACCOUNT)),
        ).toEqual(Option.some({ token: "pat", serverUrl: "https://jira.corp/jira" }));
        // An account with no stored token has no credential.
        expect(
          yield* host.credentials
            .get(JIRA)
            .pipe(
              Effect.provideService(
                IssueTrackerHost.IssueTrackerAccount,
                IssueTrackerAccountId.make("gone"),
              ),
            ),
        ).toEqual(Option.none());
      }).pipe(Effect.provide(layer));
    },
  );
});
