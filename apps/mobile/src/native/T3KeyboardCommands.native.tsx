import type { KeyChord } from "@t3tools/client-runtime/native-keybindings";
import type { NeedsYouKeyPress } from "@t3tools/client-runtime/state/needs-you-session";
import { requireNativeView } from "expo";
import type { PropsWithChildren } from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

import type { HardwareKeyboardCommand } from "../features/keyboard/hardwareKeyboardCommands";

interface NativeKeyboardCommandsProps extends ViewProps {
  readonly enabledCommands: ReadonlyArray<HardwareKeyboardCommand>;
  readonly needsYouChords: ReadonlyArray<KeyChord>;
  readonly onCommand: (
    event: NativeSyntheticEvent<{
      readonly command: HardwareKeyboardCommand;
      readonly press?: NeedsYouKeyPress;
    }>,
  ) => void;
}

const NO_CHORDS: ReadonlyArray<KeyChord> = [];

const NativeKeyboardCommands = requireNativeView<NativeKeyboardCommandsProps>("T3KeyboardCommands");

export function T3KeyboardCommands(
  props: PropsWithChildren<{
    readonly enabledCommands: ReadonlyArray<HardwareKeyboardCommand>;
    readonly needsYouChords?: ReadonlyArray<KeyChord>;
    readonly onCommand: (command: HardwareKeyboardCommand, press?: NeedsYouKeyPress) => void;
  }>,
) {
  return (
    <NativeKeyboardCommands
      onCommand={({ nativeEvent }) => props.onCommand(nativeEvent.command, nativeEvent.press)}
      enabledCommands={props.enabledCommands}
      needsYouChords={props.needsYouChords ?? NO_CHORDS}
      style={{ flex: 1 }}
    >
      {props.children}
    </NativeKeyboardCommands>
  );
}
