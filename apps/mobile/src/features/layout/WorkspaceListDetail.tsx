import type { ReactNode } from "react";
import { View } from "react-native";

import { cn } from "../../lib/cn";
import { useWorkspacePaneState } from "./adaptive-workspace-context";

/** On a narrower page the detail covers the list. */
const BESIDE_MIN_WIDTH = 720;

/**
 * Whether a page has room for its list and the open entry side by side. A page does not measure
 * itself for this: on iPad its first layout is as wide as the window, sidebar included.
 */
export const useDetailBesideList = () =>
  useWorkspacePaneState().panes.contentPaneWidth >= BESIDE_MIN_WIDTH;

const reachable = (shown: boolean) =>
  ({
    pointerEvents: shown ? "auto" : "none",
    accessibilityElementsHidden: !shown,
    importantForAccessibility: shown ? "auto" : "no-hide-descendants",
  }) as const;

/**
 * A page's list and the entry open in it: side by side where the page has the room, else the open
 * entry covers the list. Both stay mounted, so what was typed in an entry is there when it opens
 * again.
 */
export function WorkspaceListDetail(props: {
  readonly list: ReactNode;
  /** Null while the list has nothing to open, and gets the whole page. */
  readonly detail: ReactNode;
  readonly detailOpen: boolean;
  readonly beside: boolean;
}) {
  const { beside, detail, detailOpen } = props;
  const splits = beside && detail !== null;
  return (
    <View className="flex-1 flex-row">
      <View
        {...reachable(beside || !detailOpen)}
        className={splits ? "w-[36%] min-w-[288px] max-w-[416px] border-r border-border" : "flex-1"}
      >
        {props.list}
      </View>
      {detail === null ? null : (
        <View
          {...reachable(beside || detailOpen)}
          className={cn(
            "bg-screen",
            beside ? "min-w-0 flex-1" : "absolute inset-0",
            !beside && !detailOpen && "opacity-0",
          )}
        >
          {detail}
        </View>
      )}
    </View>
  );
}
