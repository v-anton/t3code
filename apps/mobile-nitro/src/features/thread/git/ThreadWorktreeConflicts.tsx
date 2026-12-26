import { useAtomValue } from "@effect/atom-react";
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
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../../i18n/messages.ts";
import { threadWorktreeConflictsAtom } from "../../../state/worktreeConflicts.ts";
import { GroupedRow, GroupedSection } from "../../../ui/Grouped.tsx";
import { Icon } from "../../../ui/Icon.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { rem, useTextRoles } from "../../../ui/typography.ts";

/** The other worktrees a thread's files conflict with, and what could not be compared. */
export function ThreadWorktreeConflicts(props: {
  readonly threadRef: ScopedThreadRef;
  readonly isGitRepo: boolean;
  readonly onOpenThread: (threadRef: ScopedThreadRef, title: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const view = useAtomValue(threadWorktreeConflictsAtom(props.threadRef));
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
      <Text
        fontSize={size("footnote")}
        color={theme.muted}
        numberOfLines={0}
        layout={{ paddingLeft: rem(1), paddingRight: rem(1) }}
      >
        {notes}
      </Text>
    );
  }
  return (
    <GroupedSection footer={notes}>
      {view.conflicts.map((conflict) => (
        <ConflictRow
          key={conflict.id}
          conflict={conflict}
          expanded={expandedId === conflict.id}
          onToggle={() => setExpandedId((id) => (id === conflict.id ? null : conflict.id))}
          onOpenThread={props.onOpenThread}
        />
      ))}
    </GroupedSection>
  );
}

function ConflictRow(props: {
  readonly conflict: WorktreeConflictRow;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onOpenThread: (threadRef: ScopedThreadRef, title: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const { conflict, expanded } = props;
  const { threadRef } = conflict;
  const detail = worktreeConflictDetail(conflict, m);
  const unlisted = worktreeConflictUnlistedFiles(conflict, m);
  return (
    <View>
      <GroupedRow
        icon="exclamationmark.triangle"
        title={worktreeConflictTitle(conflict, m)}
        {...(detail === "" ? {} : { subtitle: detail })}
        accessory={
          <Icon name={expanded ? "chevron.up" : "chevron.down"} size={16} color={theme.chevron} />
        }
        onPress={props.onToggle}
      />
      {expanded ? (
        <>
          <View
            layout={{
              gap: rem(0.375),
              paddingLeft: rem(1),
              paddingRight: rem(1),
              paddingBottom: rem(0.75),
            }}
          >
            {[...conflict.paths, ...(unlisted === null ? [] : [unlisted])].map((line) => (
              <Text key={line} fontSize={size("footnote")} color={theme.muted} numberOfLines={0}>
                {line}
              </Text>
            ))}
          </View>
          {threadRef === null ? null : (
            <GroupedRow
              title={m(msg("Open thread"))}
              // The row above cuts a long title off.
              subtitle={conflict.name}
              chevron
              onPress={() => props.onOpenThread(threadRef, conflict.name)}
            />
          )}
        </>
      ) : null}
    </View>
  );
}
