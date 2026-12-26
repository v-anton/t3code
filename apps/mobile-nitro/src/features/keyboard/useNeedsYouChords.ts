import { useAtomValue } from "@effect/atom-react";
import {
  activeKeybindings,
  commandChords,
  type KeyChord,
} from "@t3tools/client-runtime/native-keybindings";
import { Platform } from "nitro-ui-core";
import { useMemo } from "react";

import { activeNavigationRouteAtom } from "../../navigation/rootNavigation.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { newChatDraftAtom } from "../../state/newChat.ts";
import { connectedEnvironmentIdsAtom } from "../../state/threadList.ts";

/** The chords that open the Needs you page, by the keybindings of the environment on screen. */
export function useNeedsYouChords(): ReadonlyArray<KeyChord> {
  const route = useAtomValue(activeNavigationRouteAtom);
  const draftEnvironmentId = useAtomValue(newChatDraftAtom, (draft) => draft?.environmentId);
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const onScreen = route.name === "NewChat" ? draftEnvironmentId : route.environmentId;
  const keybindings = useAtomValue(environmentPresentations.serverConfigsAtom, (serverConfigs) =>
    activeKeybindings(serverConfigs, onScreen, connected),
  );
  const terminalFocus = route.name === "ThreadTerminal";
  return useMemo(
    () =>
      commandChords(keybindings, "needsYou.open", {
        when: { terminalFocus },
        mod: Platform.OS === "ios" ? "meta" : "ctrl",
      }),
    [keybindings, terminalFocus],
  );
}
