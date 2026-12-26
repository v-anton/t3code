import { createThreadWorktreeConflictsAtomFamily } from "@t3tools/client-runtime/state/worktree-conflicts";

import { environmentProjects } from "./projects";
import { serverEnvironment } from "./server";
import { environmentThreadDetails, environmentThreadShells } from "./threads";
import { vcsEnvironment } from "./vcs";

export const threadWorktreeConflictsAtom = createThreadWorktreeConflictsAtomFamily({
  configValueAtom: serverEnvironment.configValueAtom,
  projectAtom: environmentProjects.projectAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  structureValueAtom: environmentThreadDetails.structureValueAtom,
  worktreeConflictsAtom: vcsEnvironment.worktreeConflicts,
});
