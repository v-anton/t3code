import { createThreadWorktreeConflictsAtomFamily } from "@t3tools/client-runtime/state/worktree-conflicts";

import { serverEnvironment } from "./server.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
} from "./threads.ts";
import { vcsEnvironment } from "./vcs.ts";

export const threadWorktreeConflictsAtom = createThreadWorktreeConflictsAtomFamily({
  configValueAtom: serverEnvironment.configValueAtom,
  projectAtom: environmentProjects.projectAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  structureValueAtom: environmentThreadDetails.structureValueAtom,
  worktreeConflictsAtom: vcsEnvironment.worktreeConflicts,
});
