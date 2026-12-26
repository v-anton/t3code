import { describe, expect, it } from "vite-plus/test";

import { forkWorkspaceChoices } from "./threadFork.ts";

const supported = {
  config: {
    environment: { capabilities: { isolatedThreadForks: true } },
    scratchWorkspaceRoot: "/scratch",
  },
  isGitRepo: true,
  project: { workspaceRoot: "/repo" },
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

  it("asks while something is still loading, and when the source's worktree is gone", () => {
    const source = { worktreePath: "/repo-wt", lineage: {} };
    for (const unknown of [
      { config: null },
      { isGitRepo: undefined },
      { isGitRepo: false },
      { project: null },
    ]) {
      expect(forkWorkspaceChoices({ ...supported, source, ...unknown })).toEqual([
        "isolated",
        "shared",
      ]);
    }
  });

  it.each([
    ["an older server", { config: { environment: { capabilities: {} } } }],
    ["a folder that is not a Git repository", { isGitRepo: false }],
    ["Scratch", { project: { workspaceRoot: "/scratch" } }],
    ["a task folder", { project: { workspaceRoot: "/repo", trackedFolders: [{ path: "../b" }] } }],
    ["a thread with nested repositories", { checkpointScopes: [{ repositoryPath: "/repo/sub" }] }],
    ["a side chat", { source: { worktreePath: null, lineage: { sideChat: true } } }],
  ])("offers only the shared checkout for %s", (_, overrides) => {
    expect(forkWorkspaceChoices({ ...supported, ...overrides })).toEqual(["shared"]);
  });
});
