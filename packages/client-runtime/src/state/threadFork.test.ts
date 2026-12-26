import { describe, expect, it } from "vite-plus/test";

import { forkWorkspaceChoices } from "./threadFork.ts";

const supported = {
  isolatedThreadForks: true,
  isGitRepo: true,
  project: { workspaceRoot: "/repo" },
  scratchWorkspaceRoot: "/scratch",
  source: { worktreePath: null, lineage: {} },
  checkpointScopes: [{}],
};

describe("forkWorkspaceChoices", () => {
  it("puts the workspace the source thread already uses first", () => {
    expect(forkWorkspaceChoices(supported)).toEqual(["shared", "isolated"]);
    expect(
      forkWorkspaceChoices({ ...supported, source: { worktreePath: "/repo-wt", lineage: {} } }),
    ).toEqual(["isolated", "shared"]);
  });

  it.each([
    ["an older server", { isolatedThreadForks: undefined }],
    ["a folder not known to be a Git repository", { isGitRepo: undefined }],
    ["Scratch", { project: { workspaceRoot: "/scratch" } }],
    ["a task folder", { project: { workspaceRoot: "/repo", trackedFolders: [{ path: "../b" }] } }],
    ["a thread with nested repositories", { checkpointScopes: [{ repositoryPath: "/repo/sub" }] }],
    ["a side chat", { source: { worktreePath: null, lineage: { sideChat: true } } }],
  ])("offers only the shared checkout for %s", (_, overrides) => {
    expect(forkWorkspaceChoices({ ...supported, ...overrides })).toEqual(["shared"]);
  });
});
