/**
 * The server's `IssueTrackerHost`: standalone tracker credentials out of the secret store, one
 * per tracker account, with the server address a self-hosted account was connected to. The first
 * account's name is stable across releases so a saved key survives upgrades.
 *
 * @module issue/IssueTrackerHostLive
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";

export function issueTrackerSecretName(
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId | null = null,
): string {
  const kind = Buffer.from(tracker, "utf8").toString("base64url");
  return accountId === null
    ? `issue-tracker-${kind}-token`
    : `issue-tracker-${kind}-account-${accountId}-token`;
}

const decoder = new TextDecoder();

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  return IssueTrackerHost.IssueTrackerHost.of({
    credentials: {
      get: (tracker) =>
        Effect.flatMap(IssueTrackerHost.IssueTrackerAccount, (accountId) =>
          Effect.all({
            token: secrets.get(issueTrackerSecretName(tracker, accountId)),
            account:
              accountId === null ? Effect.succeedNone : bindings.getAccount({ tracker, accountId }),
          }),
        ).pipe(
          Effect.map(({ token, account }) =>
            Option.map(token, (bytes): IssueTrackerCredential => ({
              token: decoder.decode(bytes),
              serverUrl: Option.getOrUndefined(account)?.serverUrl,
            })),
          ),
          Effect.mapError(
            (cause) =>
              new IssueTrackerError({
                tracker,
                operation: "readCredential",
                reason: "failed",
                detail: "The stored credential could not be read.",
                cause,
              }),
          ),
        ),
    },
  });
});

export const layer = Layer.effect(IssueTrackerHost.IssueTrackerHost, make);
