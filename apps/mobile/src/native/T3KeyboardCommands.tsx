import type { KeyChord } from "@t3tools/client-runtime/native-keybindings";
import type { NeedsYouKeyPress } from "@t3tools/client-runtime/state/needs-you-session";
import type { PropsWithChildren } from "react";
import { View } from "react-native";

import type { HardwareKeyboardCommand } from "../features/keyboard/hardwareKeyboardCommands";

export function T3KeyboardCommands(
  props: PropsWithChildren<{
    readonly enabledCommands: ReadonlyArray<HardwareKeyboardCommand>;
    readonly needsYouChords?: ReadonlyArray<KeyChord>;
    readonly onCommand: (command: HardwareKeyboardCommand, press?: NeedsYouKeyPress) => void;
  }>,
) {
  return <View className="flex-1">{props.children}</View>;
}
