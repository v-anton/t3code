import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { getMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../ui/toast";

export async function reportMemoryFailure(
  result: AtomCommandResult<unknown, unknown>,
  title: string,
) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: atomCommandFailureMessage(result, await getMessages()),
    }),
  );
}
