import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  WORKTREE_CONFLICTS_BASIS,
  type WorktreeConflictRow,
  worktreeConflictDetail,
  worktreeConflictsMarkerLabel,
  worktreeConflictsUnavailableText,
  worktreeConflictTitle,
  worktreeConflictUnlistedFiles,
  worktreesNotComparedText,
} from "@t3tools/client-runtime/state/worktree-conflicts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ArrowRightIcon, ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { useId, useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { readThreadShell } from "~/state/entities";
import { threadWorktreeConflictsAtom } from "~/state/worktreeConflicts";
import { buildThreadRouteParams } from "~/threadRoutes";

import { StartTruncatedPath } from "../StartTruncatedPath";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

/** The other worktrees a thread's files conflict with, and what could not be compared. */
export function ThreadWorktreeConflicts(props: {
  readonly threadRef: ScopedThreadRef;
  readonly isGitRepo: boolean;
  /** Conflicts always show, because the header's marker opens them here. */
  readonly showNotes: boolean;
}) {
  const m = useMessages();
  const view = useAtomValue(threadWorktreeConflictsAtom(props.threadRef));
  const [expandedId, setExpandedId] = useState<string | null>(null);
  if (view === null || (view.conflicts.length === 0 && !props.showNotes)) return null;
  if (view.unavailable !== null) {
    return props.isGitRepo ? (
      <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
        {worktreeConflictsUnavailableText(view.unavailable, m)}
      </p>
    ) : null;
  }
  return (
    <div data-thread-details-worktree-conflicts className="flex flex-col">
      {view.conflicts.map((conflict) => (
        <ConflictRow
          key={conflict.id}
          conflict={conflict}
          panelRef={props.threadRef}
          expanded={expandedId === conflict.id}
          onToggle={() => setExpandedId((id) => (id === conflict.id ? null : conflict.id))}
        />
      ))}
      <div className="flex flex-col gap-1 px-2.5 py-1.5 text-xs text-muted-foreground">
        {view.notCompared.map((entry) => (
          <p key={entry.reason}>{worktreesNotComparedText(entry, m)}</p>
        ))}
        <p>{m(WORKTREE_CONFLICTS_BASIS)}</p>
      </div>
    </div>
  );
}

function ConflictRow(props: {
  readonly conflict: WorktreeConflictRow;
  readonly panelRef: ScopedThreadRef;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const bodyId = useId();
  const { conflict, expanded } = props;
  const { threadRef } = conflict;
  const title = worktreeConflictTitle(conflict, m);
  const unlisted = worktreeConflictUnlistedFiles(conflict, m);
  const openThread = (ref: ScopedThreadRef) => {
    const routeRef = resolveThreadOpenRoute(ref, readThreadShell(ref), view !== window);
    if (scopedThreadKey(routeRef) === scopedThreadKey(props.panelRef)) return;
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(routeRef) });
  };
  return (
    <div className="flex flex-col">
      <SharedTooltipTrigger
        side="left"
        // Rows sit 8px inside the card; clear its edge instead of overlapping it.
        sideOffset={16}
        render={
          <ThreadDetailsControl
            multiline={expanded}
            aria-expanded={expanded}
            aria-controls={expanded ? bodyId : undefined}
            onClick={props.onToggle}
          />
        }
        label={title}
      >
        <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
        <span
          dir="auto"
          className={cn(
            "min-w-0 flex-1",
            expanded ? "whitespace-normal wrap-anywhere" : "truncate",
          )}
        >
          {title}
        </span>
        <span className="max-w-1/2 shrink-0 truncate text-xs font-normal tabular-nums text-muted-foreground">
          {worktreeConflictDetail(conflict, m)}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            THREAD_DETAILS_PANEL_CHEVRON_CLASS,
            "transition-transform",
            !expanded && "-rotate-90",
          )}
        />
      </SharedTooltipTrigger>
      {expanded ? (
        <div id={bodyId} className="flex flex-col ps-4">
          <ul className="m-0 flex max-h-[13.5rem] list-none flex-col gap-1.5 overflow-y-auto px-2.5 py-1.5 text-xs text-muted-foreground">
            {conflict.paths.map((path) => (
              <li key={path} className="flex min-w-0">
                <StartTruncatedPath path={path} />
              </li>
            ))}
            {unlisted === null ? null : <li>{unlisted}</li>}
          </ul>
          {threadRef === null ? null : (
            <ThreadDetailsControl tone="muted" onClick={() => openThread(threadRef)}>
              <ArrowRightIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>{gt`Open thread`}</span>
            </ThreadDetailsControl>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Shows that the thread has conflicts while its details are closed, and opens them. */
export function WorktreeConflictsIndicator(props: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const ownerDocument = useOwnerWindow().document;
  const count = useAtomValue(
    threadWorktreeConflictsAtom(props.threadRef),
    (view) => view?.conflicts.length ?? 0,
  );
  if (count === 0) return null;
  const label = worktreeConflictsMarkerLabel(count, m);
  return (
    <SharedTooltipTrigger
      side="bottom"
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={label}
          onClick={() => {
            // The card turns this into its inline form where that fits.
            useRightPanelStore.getState().setThreadPanelOpen(props.threadRef, "popover", true);
            // Details that are open already may be scrolled away from the conflicts.
            ownerDocument
              .querySelector<HTMLElement>("[data-thread-details-worktree-conflicts] button")
              ?.focus();
          }}
        />
      }
      label={label}
    >
      <TriangleAlertIcon aria-hidden className="text-warning-foreground" />
    </SharedTooltipTrigger>
  );
}
