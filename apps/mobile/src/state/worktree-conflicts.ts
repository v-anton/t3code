import { useAtomValue } from "@effect/atom-react";
import {
  createThreadWorktreeConflictsAtomFamily,
  type WorktreeConflictsView,
} from "@t3tools/client-runtime/state/worktree-conflicts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { environmentProjects } from "./projects";
import { serverEnvironment } from "./server";
import { environmentThreadDetails, environmentThreadShells } from "./threads";
import { vcsEnvironment } from "./vcs";

const threadWorktreeConflictsAtom = createThreadWorktreeConflictsAtomFamily({
  configValueAtom: serverEnvironment.configValueAtom,
  projectAtom: environmentProjects.projectAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  structureValueAtom: environmentThreadDetails.structureValueAtom,
  worktreeConflictsAtom: vcsEnvironment.worktreeConflicts,
});
const NO_CONFLICTS_ATOM = Atom.make<WorktreeConflictsView | null>(null);

const conflictsAtom = (ref: ScopedThreadRef | null) =>
  ref === null ? NO_CONFLICTS_ATOM : threadWorktreeConflictsAtom(ref);

/** `ref` is null for a thread the server does not have yet. */
export function useThreadWorktreeConflicts(ref: ScopedThreadRef | null) {
  return useAtomValue(conflictsAtom(ref));
}

export function useThreadWorktreeConflictCount(ref: ScopedThreadRef | null) {
  return useAtomValue(conflictsAtom(ref), (view) => view?.conflicts.length ?? 0);
}
