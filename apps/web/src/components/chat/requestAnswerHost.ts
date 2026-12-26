import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { answerNotSentMessage } from "@t3tools/client-runtime/state/needs-you-copy";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import type { MessageResolver } from "~/i18n/messages";

/**
 * Where a request card shows outside its thread, such as the Needs you queue. The host says when
 * an answer counts and hears how it went. Its keys press the button marked with `data-answer`.
 */
export interface RequestAnswerHost {
  /** Answers do nothing for now, so the card's buttons look inactive. */
  readonly held: boolean;
  /** The choice a number picked, counted from 0, where a press on a choice sends it at once. */
  readonly armed: number | null;
  /** Called right before an answer is sent. False keeps it back. `retry` sends it once more. */
  readonly begin: (retry?: () => void) => boolean;
  /** Null once the answer landed, or why it did not. */
  readonly settle: (error: string | null) => void;
}

/** Why an answer did not land, or null when it did. */
export function answerFailure(
  result: AtomCommandResult<unknown, unknown>,
  resolve: MessageResolver,
): string | null {
  if (result._tag === "Success") return null;
  const failure = isAtomCommandInterrupted(result)
    ? undefined
    : thrownErrorMessage(squashAtomCommandFailure(result), resolve);
  return failure ?? answerNotSentMessage(resolve);
}
