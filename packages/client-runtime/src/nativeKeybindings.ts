import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";

import { canWhenClauseMatch } from "./keybindingWhen.ts";

/** A chord as a native app registers it with its platform. */
export interface KeyChord {
  readonly key: string;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}

/**
 * The keybindings that count on a client of several environments: those of the one the user is
 * looking at, else of the first connected one, else the defaults.
 */
export function activeKeybindings(
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly keybindings: ResolvedKeybindingsConfig }>,
  onScreen: EnvironmentId | null | undefined,
  connected: ReadonlyArray<EnvironmentId>,
): ResolvedKeybindingsConfig {
  const config = [...(onScreen ? [onScreen] : []), ...connected]
    .map((id) => serverConfigs.get(id))
    .find((each) => each !== undefined);
  // A config cached before the app asked for keybindings has none.
  return config?.keybindings.length ? config.keybindings : DEFAULT_RESOLVED_KEYBINDINGS;
}

/**
 * The chords that run `command`. As on web, a later rule takes a chord from the ones before it,
 * also for a command the app does not have.
 */
export function commandChords(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  context: {
    /** What is known of the names a rule's `when` uses. */
    readonly when: Readonly<Record<string, boolean>>;
    /** The key that `mod` stands for. */
    readonly mod: "meta" | "ctrl";
  },
): ReadonlyArray<KeyChord> {
  const { when, mod } = context;
  const taken = new Set<string>();
  const chords: KeyChord[] = [];
  for (const rule of [...keybindings].reverse()) {
    if (!canWhenClauseMatch(rule.whenAst, when)) continue;
    const { key, metaKey, ctrlKey, shiftKey, altKey, modKey } = rule.shortcut;
    const chord = {
      key,
      meta: metaKey || (modKey && mod === "meta"),
      ctrl: ctrlKey || (modKey && mod === "ctrl"),
      shift: shiftKey,
      alt: altKey,
    };
    const id = JSON.stringify(chord);
    if (taken.has(id)) continue;
    taken.add(id);
    if (rule.command === command) chords.push(chord);
  }
  return chords;
}
