import { createNeedsYouAtoms } from "@t3tools/client-runtime/state/needs-you";
import { createReachableShellsLiveAtom } from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";

const reachableShellsLiveAtom = createReachableShellsLiveAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  shellStateValueAtom: environmentShell.stateValueAtom,
  requiresPrimaryEnvironment: () => false,
});

const threadsLoadingAtom = Atom.make((get) => {
  const { isReady, entries } = get(environmentCatalog.catalogValueAtom);
  return !(isReady && entries.size === 0) && !get(reachableShellsLiveAtom);
}).pipe(Atom.withLabel("mobile-needs-you-threads-loading"));

export const needsYou = createNeedsYouAtoms(connectionAtomRuntime, {
  askingThreadsAtom: environmentThreadShells.askingThreadsAtom,
  threadsLoadingAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  workflowCounts: serverEnvironment.workflowCounts,
  workflowsLive: serverEnvironment.workflowsLive,
});
