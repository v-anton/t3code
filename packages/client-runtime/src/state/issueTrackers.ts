import {
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
  WS_METHODS,
  issueTrackerBindingScopes,
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
  type IssueTrackerProjectBinding,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";

/**
 * Standalone issue trackers (Linear, Jira) per environment: which are connected, as whom, which
 * scopes they reach, and which project is bound to which scope. One query carries all of it, and
 * every mutation refreshes that query, so the settings page never shows a stale status.
 */
export function createIssueTrackerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const connections = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:issue-trackers:connections",
    tag: WS_METHODS.issueTrackersList,
  });
  const refresh = (environmentId: Parameters<typeof connections>[0]["environmentId"]) =>
    connections({ environmentId, input: {} });
  // Connect, disconnect and bind all edit one environment's tracker state; serialized so a
  // disconnect cannot race the bind of a project to the tracker being removed.
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  return {
    connections,
    /** Saves a credential the tracker accepted, or removes the stored one with a null token. */
    connect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:connect",
      tag: WS_METHODS.issueTrackersConnect,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
    bindProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:issue-trackers:bind-project",
      tag: WS_METHODS.issueTrackersBindProject,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
  };
}

// Tracker packages name their credential and scope in English, so a sentence is translated only
// when it matches a known tracker's whole sentence; any other tracker keeps the English one.
function knownTrackerSentence(
  english: string,
  candidates: ReadonlyArray<string>,
  resolve: MFunctionType,
): string {
  const known = candidates.find((candidate) => mFallback(candidate) === english);
  return known === undefined ? english : resolve(known);
}

const SERVER_TRACKER_DETAILS = [msg("Issues cannot be browsed for this host yet.")];

/** A tracker's `detail` from the issue list, translated when it is a fixed server line. */
export function issueTrackerDetailText(detail: string, resolve: MFunctionType = mFallback): string {
  return knownTrackerSentence(detail, SERVER_TRACKER_DETAILS, resolve);
}

/** Every project's binding, whichever account it was made with. */
export function issueTrackerBindings(
  list: IssueTrackerConnectionList | null | undefined,
): IssueTrackerConnectionList["bindings"] {
  return { ...list?.bindings, ...list?.accountBindings };
}

/**
 * One settings row per standalone account: each tracker's lead row, then its added accounts. A row
 * is named by tracker plus lead-or-added, because the lead's account id appears when its account
 * is first connected and changes when it is disconnected; `key` stays put through both.
 */
export function issueTrackerRows(
  list: IssueTrackerConnectionList | null | undefined,
): ReadonlyArray<{
  readonly connection: IssueTrackerConnection;
  readonly lead: boolean;
  readonly key: string;
}> {
  return (list?.trackers ?? []).flatMap((lead) => [
    { connection: lead, lead: true, key: `${lead.tracker}-lead` },
    ...(list?.accounts ?? [])
      .filter((account) => account.tracker === lead.tracker)
      .map((connection) => ({
        connection,
        lead: false,
        key: `${connection.tracker}-${connection.accountId ?? ""}`,
      })),
  ]);
}

/** The connection a settings route names: the tracker's lead row unless it names an added account. */
export function findIssueTrackerConnection(
  list: IssueTrackerConnectionList | null | undefined,
  tracker: string,
  accountId: string | undefined,
): IssueTrackerConnection | undefined {
  const rows = issueTrackerRows(list).filter((row) => row.connection.tracker === tracker);
  return (
    accountId === undefined
      ? rows.find((row) => row.lead)
      : rows.find((row) => row.connection.accountId === accountId)
  )?.connection;
}

/** Whether a project binding reads through this account of the tracker. */
function issueTrackerBindingIsFor(
  binding: IssueTrackerProjectBinding,
  tracker: Pick<IssueTrackerConnection, "tracker" | "accountId">,
): boolean {
  return binding.tracker === tracker.tracker && binding.accountId === tracker.accountId;
}

/**
 * The line under a tracker's name. A connected tracker lists nothing until a project is linked
 * to one of its scopes, so the line says how many are, and what to do when none is.
 */
export function issueTrackerSummary(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
  resolve: MFunctionType = mFallback,
): string {
  if (!tracker.connected) {
    const credential = tracker.credential.label.toLowerCase();
    return tracker.server === undefined
      ? knownTrackerSentence(
          `Not connected. Add a ${credential} to list its issues.`,
          [msg("Not connected. Add a personal api key to list its issues.")],
          resolve,
        )
      : knownTrackerSentence(
          `Not connected. Add a ${tracker.server.label.toLowerCase()} and a ${credential} to list its issues.`,
          [msg("Not connected. Add a server url and a personal access token to list its issues.")],
          resolve,
        );
  }
  if (tracker.account === null)
    return tracker.detail ?? resolve(msg("The saved credential was rejected."));
  const linked = Object.values(bindings).filter((binding) =>
    issueTrackerBindingIsFor(binding, tracker),
  ).length;
  const account = tracker.account;
  return linked === 0
    ? tracker.server === undefined
      ? knownTrackerSentence(
          `Connected as ${account} · no projects linked yet. Pick a ${tracker.scopeNoun} for a project to list its issues.`,
          [
            msg(
              "Connected as {account} · no projects linked yet. Pick a team for a project to list its issues.",
              { account },
            ),
          ],
          resolve,
        )
      : knownTrackerSentence(
          `Connected as ${account} · no projects linked yet. Bind a ${tracker.displayName} ${tracker.scopeNoun} to one of your projects to list its issues.`,
          [
            msg(
              "Connected as {account} · no projects linked yet. Bind a Jira project to one of your projects to list its issues.",
              { account },
            ),
          ],
          resolve,
        )
    : resolve(
        msg(
          "{count, plural, one {Connected as {account} · {count} project linked} other {Connected as {account} · {count} projects linked}}",
          { account: tracker.account, count: linked },
        ),
      );
}

type TrackerAccount = Pick<IssueTrackerConnection, "tracker" | "accountId">;

export function boundIssueTrackerScopes(
  tracker: TrackerAccount,
  binding: IssueTrackerProjectBinding | undefined,
): ReadonlyArray<string> {
  return binding !== undefined && issueTrackerBindingIsFor(binding, tracker)
    ? issueTrackerBindingScopes(binding)
    : [];
}

export function issueTrackerBindingFor(
  { tracker, accountId }: TrackerAccount,
  current: ReadonlyArray<string>,
  scopes: ReadonlyArray<string>,
): IssueTrackerProjectBinding | null {
  const kept = current.filter((key) => scopes.includes(key));
  const [scope, ...additionalScopes] = [...kept, ...scopes.filter((key) => !kept.includes(key))];
  if (scope === undefined) return null;
  return {
    tracker,
    ...(accountId === undefined ? {} : { accountId }),
    scope,
    ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
  };
}

/** The request that saves a project's picks under this account; an unbind names the account. */
export function issueTrackerBindInput(
  projectId: ProjectId,
  { accountId }: TrackerAccount,
  binding: IssueTrackerProjectBinding | null,
): IssueTrackerBindProjectInput {
  return binding === null && accountId !== undefined
    ? { projectId, binding, accountId }
    : { projectId, binding };
}

export function issueTrackerScopeOptions(
  tracker: IssueTrackerConnection,
  bound: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly name: string; readonly addable: boolean }> {
  const offered = new Set(tracker.scopes.map((scope) => scope.key));
  const full = bound.length > MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES;
  return [
    ...tracker.scopes,
    ...bound.filter((key) => !offered.has(key)).map((key) => ({ key, name: key })),
  ].map((scope) => ({ ...scope, addable: !full || bound.includes(scope.key) }));
}

export function hasIssueTrackerTeams(
  tracker: IssueTrackerConnection,
  bindings: IssueTrackerConnectionList["bindings"],
): boolean {
  return (
    tracker.scopes.length > 0 ||
    Object.values(bindings).some((binding) => issueTrackerBindingIsFor(binding, tracker))
  );
}
