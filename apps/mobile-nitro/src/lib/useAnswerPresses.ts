import type {
  RequestAnswerHost,
  RequestAnswerPresses,
} from "@t3tools/client-runtime/state/request-answer-host";
import { Platform } from "nitro-ui-core";
import { useImperativeHandle } from "react";

/** The keys that send an answer, as their keyboard names them. */
export const SEND_ANSWER_KEYS = Platform.OS === "android" ? "Ctrl Enter" : "⌘ Enter";

/**
 * Gives the card's host what its buttons do, as the last render has them. The keys use it, and so
 * does "Try again", which then sends what the fields hold now.
 */
export function useAnswerPresses(
  host: RequestAnswerHost | undefined,
  presses: RequestAnswerPresses,
): void {
  useImperativeHandle(host?.presses, () => presses);
}
