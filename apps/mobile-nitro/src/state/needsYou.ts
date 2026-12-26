import { createNeedsYouAtoms } from "@t3tools/client-runtime/state/needs-you";
import { createReachableShellsLiveAtom } from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentCatalog, environmentPresentations, environmentShell } from "./environments.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreadShells } from "./threads.ts";

const reachableShellsLiveAtom = createReachableShellsLiveAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  shellStateValueAtom: environmentShell.stateValueAtom,
  requiresPrimaryEnvironment: () => false,
});

const threadsLoadingAtom = Atom.make((get) => {
  const { isReady, entries } = get(environmentCatalog.catalogValueAtom);
  return !(isReady && entries.size === 0) && !get(reachableShellsLiveAtom);
}).pipe(Atom.withLabel("nitro:needs-you-threads-loading"));

export const needsYou = createNeedsYouAtoms(connectionAtomRuntime, {
  askingThreadsAtom: environmentThreadShells.askingThreadsAtom,
  threadsLoadingAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  workflowCounts: serverEnvironment.workflowCounts,
  workflowsLive: serverEnvironment.workflowsLive,
});
