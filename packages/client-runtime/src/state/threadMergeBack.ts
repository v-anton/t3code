import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2MergeBackChanges,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { msg, part, plural, type M, type Msg } from "gt-i18n";

export type MergeBackChoice = "changes" | "conversation";

/**
 * What merging `fork` back can bring along, the default first. A single choice needs no menu: a
 * fork in its target's folder already shares its files, and an older server drops the request.
 */
export function mergeBackChoices(input: {
  readonly mergeBackChanges: boolean | undefined;
  readonly fork: { readonly worktreePath: string | null } | null | undefined;
  readonly target: { readonly worktreePath: string | null } | null | undefined;
}): readonly [MergeBackChoice, ...ReadonlyArray<MergeBackChoice>] {
  const worktreePath = input.fork?.worktreePath ?? null;
  return input.mergeBackChanges === true &&
    worktreePath !== null &&
    worktreePath !== input.target?.worktreePath
    ? ["changes", "conversation"]
    : ["conversation"];
}

export const MERGE_BACK_COPY = {
  changes: {
    label: msg("With code changes"),
    description: msg("Sends a patch, applies nothing"),
  },
  conversation: {
    label: msg("Conversation only"),
    description: msg("Leaves file changes out"),
  },
} as const satisfies Record<
  MergeBackChoice,
  { readonly label: string; readonly description: string }
>;

function describeConflicts(
  merge: Extract<OrchestrationV2MergeBackChanges, { status: "carried" }>["merge"],
): string | Msg {
  switch (merge.status) {
    case "clean":
      return msg("No conflicts with this thread's last saved files");
    case "unknown":
      return msg("Could not check for conflicts");
    case "conflicts": {
      const count = merge.pathCount;
      // Git can report a conflict without naming a file.
      return count === 0
        ? msg("Conflicts with this thread's last saved files")
        : msg`${plural({ count }, { one: part`${{ count }} file conflicts with this thread's last saved files`, other: part`${{ count }} files conflict with this thread's last saved files` })}`;
    }
  }
}

const UNAVAILABLE = {
  several_repositories: msg("File changes not included: the fork works in several repositories"),
  no_longer_isolated: msg("File changes not included: the fork left its own worktree"),
  not_saved: msg("File changes not included: the fork's files were not saved"),
  failed: msg("File changes not included: they could not be read"),
} as const satisfies Record<
  Extract<OrchestrationV2MergeBackChanges, { status: "unavailable" }>["reason"],
  string
>;

function describeChanges(changes: OrchestrationV2MergeBackChanges, resolve: M): string {
  const list = (
    messages: ReadonlyArray<string | Msg>,
    { importedFiles, laterTurns }: { readonly importedFiles: number; readonly laterTurns: number },
  ) =>
    [
      ...messages,
      ...(importedFiles > 0 ? [msg("Files the fork only pulled in are not included")] : []),
      ...(laterTurns > 0 ? [msg("The fork's later work is not included")] : []),
    ]
      .map((message) => resolve(message))
      .join(" · ");
  switch (changes.status) {
    case "unchanged":
      return list([msg("No new file changes in the fork")], changes);
    case "same_checkout":
      return resolve(
        msg("The fork works in this thread's checkout, so its files are already here"),
      );
    case "unavailable":
      return resolve(UNAVAILABLE[changes.reason]);
    case "carried": {
      const count = changes.fileCount;
      return list(
        [
          msg`${plural({ count }, { one: part`Includes a patch of ${{ count }} file`, other: part`Includes a patch of ${{ count }} files` })}`,
          describeConflicts(changes.merge),
        ],
        changes,
      );
    }
  }
}

/** The server lets one merge-back at a time wait for a thread's next message. */
const findPendingMergeBack = (
  threadId: ThreadId | undefined,
  contextTransfers: OrchestrationV2ThreadProjection["contextTransfers"] | undefined,
) =>
  contextTransfers?.find(
    (transfer) =>
      transfer.type === "merge_back" &&
      transfer.status === "pending" &&
      transfer.targetThreadId === threadId &&
      // The server records an error on a transfer the next message cannot deliver.
      transfer.error === null,
  );

/** A fork was merged into this thread and the next message sent here will deliver its context. */
export function hasPendingMergeBack(
  threadId: ThreadId | undefined,
  contextTransfers: OrchestrationV2ThreadProjection["contextTransfers"] | undefined,
): boolean {
  return findPendingMergeBack(threadId, contextTransfers) !== undefined;
}

/** What the pending merge-back brought of its fork's files, or null when it was not asked to. */
export function describePendingMergeBack(
  threadId: ThreadId | undefined,
  contextTransfers: OrchestrationV2ThreadProjection["contextTransfers"] | undefined,
  resolve: M,
): string | null {
  const changes = findPendingMergeBack(threadId, contextTransfers)?.changes;
  return changes === undefined ? null : describeChanges(changes, resolve);
}
