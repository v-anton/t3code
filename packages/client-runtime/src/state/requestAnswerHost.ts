import type { M } from "gt-i18n";

import { thrownErrorMessage } from "../errors/translatable.ts";
import { answerNotSentMessage } from "./needsYouCopy.ts";
import type { NeedsYouFocusStatus } from "./needsYouSession.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

/**
 * What the queue's keys, and "Try again", press on the card it shows. A card leaves out what it has
 * no answer for.
 */
export interface RequestAnswerPresses {
  readonly allow?: () => void;
  readonly decline?: () => void;
  readonly send?: () => void;
  /** The answer at this place, counted from 0. */
  readonly option?: (index: number) => void;
}

/**
 * Where a request card shows outside its thread, such as the Needs you queue. The host says when
 * an answer counts and hears how it went.
 */
export interface RequestAnswerHost {
  /** Where the request stands, or null for a card that is kept out of sight. */
  readonly status: NeedsYouFocusStatus | null;
  /** Answers do nothing for now, so the card's buttons look inactive. */
  readonly held: boolean;
  /** The choice a number picked, counted from 0, where a press on a choice sends it at once. */
  readonly armed: number | null;
  /** Drops that pick, for a later press on a choice that still needs its reason. */
  readonly disarm: () => void;
  /** Called right before an answer is sent. False keeps it back. `retry` sends it once more. */
  readonly begin: (retry?: () => void) => boolean;
  /** Null once the answer landed, or why it did not. */
  readonly settle: (error: string | null) => void;
  /**
   * The native apps' cards put here what their buttons do now. The web app fills it once, and
   * presses the buttons marked with `data-answer`. A card that is kept out of sight gets none.
   */
  readonly presses?: { current: RequestAnswerPresses | null };
}

/** Why an answer did not land, or null when it did. */
export function answerFailure(
  result: AtomCommandResult<unknown, unknown>,
  resolve: M,
): string | null {
  if (result._tag === "Success") return null;
  const failure = isAtomCommandInterrupted(result)
    ? undefined
    : thrownErrorMessage(squashAtomCommandFailure(result), resolve);
  return failure ?? answerNotSentMessage(resolve);
}
