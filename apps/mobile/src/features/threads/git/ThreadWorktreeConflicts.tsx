import {
  WORKTREE_CONFLICTS_BASIS,
  type WorktreeConflictRow,
  worktreeConflictDetail,
  worktreeConflictsUnavailableText,
  worktreeConflictTitle,
  worktreeConflictUnlistedFiles,
  worktreesNotComparedText,
} from "@t3tools/client-runtime/state/worktree-conflicts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListSection } from "../../../components/ui/ListSection";
import { RowPressable } from "../../../components/ui/RowPressable";
import { useThreadWorktreeConflicts } from "../../../state/worktree-conflicts";

/** The other worktrees a thread's files conflict with, and what could not be compared. */
export function ThreadWorktreeConflicts(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly isGitRepo: boolean;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const m = useMessages();
  const view = useThreadWorktreeConflicts(props.threadRef);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  if (view === null || (view.unavailable !== null && !props.isGitRepo)) return null;
  const notes =
    view.unavailable !== null
      ? worktreeConflictsUnavailableText(view.unavailable, m)
      : [
          ...view.notCompared.map((entry) => worktreesNotComparedText(entry, m)),
          m(WORKTREE_CONFLICTS_BASIS),
        ].join("\n");
  if (view.conflicts.length === 0) {
    return (
      <Text textRole="footnote" className="px-4 text-foreground-muted">
        {notes}
      </Text>
    );
  }
  return (
    <ListSection footer={notes}>
      {view.conflicts.map((conflict) => (
        <ConflictRow
          key={conflict.id}
          conflict={conflict}
          expanded={expandedId === conflict.id}
          onToggle={() => setExpandedId((id) => (id === conflict.id ? null : conflict.id))}
          onOpenThread={props.onOpenThread}
        />
      ))}
    </ListSection>
  );
}

function ConflictRow(props: {
  readonly conflict: WorktreeConflictRow;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { conflict, expanded } = props;
  const { threadRef } = conflict;
  const title = worktreeConflictTitle(conflict, m);
  const detail = worktreeConflictDetail(conflict, m);
  const unlisted = worktreeConflictUnlistedFiles(conflict, m);
  return (
    <>
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[title, detail].filter(Boolean).join(", ")}
        accessibilityState={{ expanded }}
        onPress={props.onToggle}
        className="bg-grouped-card"
      >
        <ListRowLayout
          icon="exclamationmark.triangle"
          label={title}
          description={detail}
          accessory={
            <SymbolView
              name={expanded ? "chevron.up" : "chevron.down"}
              size={16}
              tintColorClassName="accent-chevron"
              type="monochrome"
              weight="semibold"
            />
          }
        />
      </RowPressable>
      {expanded ? (
        <>
          <View className="gap-1.5 px-4 pb-3">
            {conflict.paths.map((path) => (
              <Text
                key={path}
                selectable
                textRole="footnote"
                className="text-foreground-muted"
                style={{ writingDirection: "ltr" }}
              >
                {path}
              </Text>
            ))}
            {unlisted === null ? null : (
              <Text textRole="footnote" className="text-foreground-muted">
                {unlisted}
              </Text>
            )}
          </View>
          {threadRef === null ? null : (
            <ListRow label={gt`Open thread`} onPress={() => props.onOpenThread(threadRef)} />
          )}
        </>
      ) : null}
    </>
  );
}
