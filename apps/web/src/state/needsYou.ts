import { createNeedsYouAtoms } from "@t3tools/client-runtime/state/needs-you";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { allReachableShellsLiveAtom, expectsPrimaryEnvironment } from "./shell";
import { environmentThreadShells } from "./threads";

const threadsLoadingAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const hasNoEnvironment = catalog.isReady && catalog.entries.size === 0;
  return !(hasNoEnvironment && !expectsPrimaryEnvironment()) && !get(allReachableShellsLiveAtom);
}).pipe(Atom.withLabel("web-needs-you-threads-loading"));

export const needsYou = createNeedsYouAtoms(connectionAtomRuntime, {
  askingThreadsAtom: environmentThreadShells.askingThreadsAtom,
  threadsLoadingAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  workflowCounts: serverEnvironment.workflowCounts,
  workflowsLive: serverEnvironment.workflowsLive,
});
