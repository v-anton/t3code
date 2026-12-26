import { useAtomValue } from "@effect/atom-react";
import { msg, part as gtPart, plural } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { needsYou } from "../../state/needsYou.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { SIDEBAR_EDGE_INSET } from "../home/ThreadListParts.tsx";

/** The first row of a thread list while something waits. */
export function NeedsYouEntryRow(props: { readonly sidebarPane: boolean }) {
  const { sidebarPane } = props;
  const theme = useTheme();
  const m = useMessages();
  const size = useTextRoles();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const count = useAtomValue(needsYou.countAtom);
  const inset = sidebarPane ? SIDEBAR_EDGE_INSET : 20;
  return (
    <Pressable
      onPress={() => selectSplitDetail(navigation, splitRole, "NeedsYou")}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 48,
        paddingLeft: inset,
        paddingRight: inset,
      }}
    >
      <Icon name="tray" size={18} color={theme.warningForeground} />
      <Text
        fontSize={size("body")}
        fontWeight="medium"
        color={sidebarPane ? theme.drawerForeground : theme.foreground}
        layout={{ flex: 1 }}
      >
        {count === 0
          ? m(msg("Nothing needs you"))
          : m(
              msg`${plural(
                { count },
                {
                  one: gtPart`${{ count }} thing needs you`,
                  other: gtPart`${{ count }} things need you`,
                },
              )}`,
            )}
      </Text>
      <Icon
        name="chevron.right"
        size={12}
        color={sidebarPane ? theme.drawerForegroundMuted : theme.muted}
      />
    </Pressable>
  );
}
