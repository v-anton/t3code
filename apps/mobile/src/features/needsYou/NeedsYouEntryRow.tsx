import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { part, plural, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, type GestureResponderEvent } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { needsYou } from "../../state/needsYou";

/** The first row of a thread list while something waits. */
export const NEEDS_YOU_LIST_ITEM = { type: "list-needs-you", key: "list-needs-you" } as const;
export type NeedsYouListItem = typeof NEEDS_YOU_LIST_ITEM;

/**
 * Whether a thread list shows the row. It holds still while the list is touched or scrolls, and
 * comes and goes in a commit of its own, which the list's scroll anchor tells from other changes.
 */
export function useNeedsYouEntry(scrolling: boolean) {
  const waits = useAtomValue(needsYou.countAtom, (count) => count > 0);
  const [shown, setShown] = useState(waits);
  const touched = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the row waits for the native scroll view to rest
  useEffect(() => {
    if (!touched.current && !scrolling) setShown(waits);
  }, [scrolling, waits]);
  return {
    shown,
    trackTouches: ({ nativeEvent }: GestureResponderEvent) => {
      touched.current = nativeEvent.touches.length > 0;
      if (!touched.current && !scrolling) setShown(waits);
    },
  };
}

export function NeedsYouEntryRow(props: { readonly pane: "screen" | "sidebar" }) {
  const gt = useGT();
  const navigation = useNavigation();
  const count = useAtomValue(needsYou.countAtom);
  const sidebarPane = props.pane === "sidebar";
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => navigation.navigate("NeedsYou", undefined, { pop: true })}
      className={cn(
        "min-h-12 flex-row items-center gap-2.5 active:opacity-60",
        sidebarPane ? "px-3" : "px-5",
      )}
    >
      <SymbolView
        accessibilityElementsHidden
        importantForAccessibility="no"
        name="tray"
        size={18}
        tintColorClassName="accent-warning-foreground"
        type="monochrome"
      />
      <Text
        className={cn(
          "min-w-0 flex-1 text-base font-t3-medium tabular-nums",
          sidebarPane ? "text-drawer-foreground" : "text-foreground",
        )}
      >
        {count === 0
          ? gt`Nothing needs you`
          : gt`${plural(
              { count },
              {
                one: part`${{ count }} thing needs you`,
                other: part`${{ count }} things need you`,
              },
            )}`}
      </Text>
      <SymbolView
        accessibilityElementsHidden
        importantForAccessibility="no"
        name="chevron.right"
        size={12}
        tintColorClassName={
          sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
      />
    </Pressable>
  );
}
