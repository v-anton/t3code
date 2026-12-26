import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { getMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";

/** Tells the user a memory command failed, unless leaving the page or a reconnect cut it short. */
export async function reportMemoryFailure(
  result: AtomCommandResult<unknown, unknown>,
  title: string,
) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  Dialog.alert(title, atomCommandFailureMessage(result, await getMessages()));
}
