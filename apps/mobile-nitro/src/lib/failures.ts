import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";

import { m as mNow, type MessageResolver } from "../i18n/messages.ts";
import { showAlert } from "../ui/uikit.ts";

/** apps/mobile's reportFailure: a failed command's error in an alert; interruptions stay quiet. */
export function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  void showAlert(title, atomCommandFailureMessage(result, mNow));
}

/** apps/mobile's formatEnvironmentQueryError: what a failed read says. */
export function environmentQueryError(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver,
): string {
  if (Cause.hasInterruptsOnly(cause)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : resolve(msg("The environment request failed."));
}
