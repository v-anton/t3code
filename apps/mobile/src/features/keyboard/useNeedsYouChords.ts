import { useAtomValue } from "@effect/atom-react";
import {
  activeKeybindings,
  commandChords,
  type KeyChord,
} from "@t3tools/client-runtime/native-keybindings";
import { useMemo } from "react";

import { useActiveNewTaskEnvironmentId } from "../../state/active-new-task";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../state/presentation";

/** The chords that open the Needs you page, by the keybindings of the environment on screen. */
export function useNeedsYouChords(pathname: string): ReadonlyArray<KeyChord> {
  const draftEnvironmentId = useActiveNewTaskEnvironmentId();
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const segments = pathname.split("/");
  const keybindings = useAtomValue(environmentPresentations.serverConfigsAtom, (serverConfigs) =>
    activeKeybindings(
      serverConfigs,
      [...serverConfigs.keys()].find((id) => segments.includes(encodeURIComponent(id))) ??
        draftEnvironmentId,
      connected,
    ),
  );
  const terminalFocus = segments[4] === "terminal";
  // The native view takes the keyboard anew for every new list.
  return useMemo(
    () =>
      commandChords(keybindings, "needsYou.open", {
        when: { terminalFocus },
        mod: process.env.EXPO_OS === "ios" ? "meta" : "ctrl",
      }),
    [keybindings, terminalFocus],
  );
}
