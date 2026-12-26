import { expect, it } from "vite-plus/test";

import { mergeBackChoices } from "./threadMergeBack.ts";

const supported = {
  mergeBackChanges: true,
  fork: { worktreePath: "/repo-fork" },
  target: { worktreePath: null },
};

it.each([
  ["a fork with its own worktree", {}, ["changes", "conversation"]],
  ["an older server, which drops the request", { mergeBackChanges: undefined }, ["conversation"]],
  ["a fork in the project folder", { fork: { worktreePath: null } }, ["conversation"]],
  ["a fork in its target's worktree", { target: { worktreePath: "/repo-fork" } }, ["conversation"]],
])("offers what a merge-back can bring for %s", (_, overrides, choices) => {
  expect(mergeBackChoices({ ...supported, ...overrides })).toEqual(choices);
});
