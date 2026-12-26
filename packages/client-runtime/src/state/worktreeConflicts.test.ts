import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { WorktreeConflictsState } from "@t3tools/contracts/worktreeConflicts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import {
  createThreadWorktreeConflictsAtomFamily,
  type threadConflictWorkspace,
  worktreeConflictsView,
  worktreesNotComparedText,
} from "./worktreeConflicts.ts";

const environmentId = EnvironmentId.make("environment-1");
const projectId = ProjectId.make("project-1");
const CHECKED_AT = "2026-07-01T00:00:00.000Z";

const worktree = (
  folder: string,
  threads: ReadonlyArray<string>,
  threadCount = threads.length,
) => ({
  folders: [folder],
  threadIds: threads.map((id) => ThreadId.make(id)),
  threadCount,
});

const state = (input: Partial<WorktreeConflictsState>): WorktreeConflictsState => ({
  status: "ready",
  conflicts: [],
  unchecked: [],
  ...input,
});

const TITLES: Readonly<Record<string, string>> = { known: "Payment retries" };
const view = (input: Partial<WorktreeConflictsState>, folder = "/repo-a") =>
  worktreeConflictsView(
    state(input),
    folder,
    environmentId,
    ({ threadId }) => TITLES[threadId] ?? null,
  );

describe("worktreeConflictsView", () => {
  it("names the other worktree from either side of a conflict", () => {
    const conflicts = [
      {
        id: "a-b",
        worktrees: [worktree("/repo-a", ["me"]), worktree("/repo-b", ["known", "x"], 12)],
        paths: ["src/a.ts"],
        pathCount: 1,
        checkedAt: CHECKED_AT,
      },
      {
        id: "c-a",
        worktrees: [worktree("/trees/repo-c", ["unknown", "y"]), worktree("/repo-a", ["me"])],
        paths: [],
        pathCount: 0,
        checkedAt: CHECKED_AT,
      },
      {
        id: "b-c",
        worktrees: [worktree("/repo-b", ["known"]), worktree("/trees/repo-c", ["unknown"])],
        paths: ["src/b.ts"],
        pathCount: 1,
        checkedAt: CHECKED_AT,
      },
    ] satisfies WorktreeConflictsState["conflicts"];

    expect(view({ conflicts })?.conflicts).toMatchObject([
      {
        id: "a-b",
        name: "Payment retries",
        moreThreads: 11,
        threadRef: { environmentId, threadId: "known" },
      },
      { id: "c-a", name: "repo-c", moreThreads: 0, threadRef: null },
    ]);
  });

  it("reports what was not compared, and says nothing while a check is pending", () => {
    const unchecked = (reason: string, peerCount: number, folder = "/repo-a") => ({
      id: `${folder}-${reason}`,
      worktree: worktree(folder, ["me"]),
      peerCount,
      reason,
    });

    expect(view({ unchecked: [unchecked("pending", 3), unchecked("limit", 2, "/repo-b")] })).toBe(
      null,
    );
    const notCompared = view({
      unchecked: [
        unchecked("from-a-newer-server", 1),
        unchecked("failed", 2),
        unchecked("limit", 4),
      ],
    })?.notCompared.map((entry) => worktreesNotComparedText(entry));
    expect(notCompared).toEqual([
      "Not compared with 4 other worktrees. Only the most recent ones are compared.",
      "Not compared with 3 other worktrees. The check failed.",
    ]);
    // Git cannot read it, so nobody knows how many others there are.
    expect(
      view({ unchecked: [unchecked("failed", 0)] })?.notCompared.map((entry) =>
        worktreesNotComparedText(entry),
      ),
    ).toEqual(["Not compared with other worktrees. The check failed."]);
  });

  it("asks for a newer Git only where that leaves a worktree unchecked", () => {
    const tooOld = {
      status: "unavailable",
      requiredGitVersion: "2.43",
      unchecked: [
        { id: "a", worktree: worktree("/repo-a", ["me"]), peerCount: 1, reason: "git-too-old" },
      ],
    };
    expect(view(tooOld)?.unavailable).toEqual({ requiredGitVersion: "2.43" });
    expect(view(tooOld, "/no-repository")).toBe(null);
  });
});

describe("createThreadWorktreeConflictsAtomFamily", () => {
  type Projection = NonNullable<Parameters<typeof threadConflictWorkspace>[0]>;
  const read = (options: { readonly offered?: boolean; readonly projection?: Projection }) => {
    let subscribed = false;
    const registry = AtomRegistry.make();
    const conflictsAtom = createThreadWorktreeConflictsAtomFamily({
      configValueAtom: () =>
        Atom.make({
          environment: { capabilities: { worktreeConflicts: options.offered ?? true } },
        } as unknown as ServerConfig),
      projectAtom: () => Atom.make({ workspaceRoot: "/repo-a" } as EnvironmentProject),
      threadShellAtom: () => Atom.make({ title: "Payment retries" } as EnvironmentThreadShell),
      structureValueAtom: (_ref, select) => Atom.make(select(options.projection ?? null)),
      worktreeConflictsAtom: () =>
        Atom.make(() => {
          subscribed = true;
          return AsyncResult.success(
            state({
              conflicts: [
                {
                  id: "a-b",
                  worktrees: [worktree("/repo-a", ["me"]), worktree("/repo-b", ["other"])],
                  paths: ["src/a.ts"],
                  pathCount: 1,
                  checkedAt: CHECKED_AT,
                },
              ],
            }),
          );
        }),
    });
    const value = registry.get(conflictsAtom({ environmentId, threadId: ThreadId.make("me") }));
    return { conflicts: value?.conflicts.length ?? 0, subscribed };
  };
  const projection = (input: {
    readonly preparation?: "root" | "worktree";
    readonly fork?: "failed" | "ready";
    readonly checkpointScopes?: number;
  }) =>
    ({
      thread: {
        projectId,
        worktreePath: null,
        forkWorkspace: input.fork && { status: input.fork },
      },
      runs: input.preparation ? [{ workspacePreparation: { type: input.preparation } }] : [],
      checkpointScopes: Array.from({ length: input.checkpointScopes ?? 0 }, () => ({})),
    }) as unknown as Projection;

  it("shows the project folder's conflicts only for a thread that works there", () => {
    const shown = { conflicts: 1, subscribed: true };
    const nothing = { conflicts: 0, subscribed: false };

    expect(read({ projection: projection({ preparation: "root" }) })).toEqual(shown);
    expect(
      read({ projection: projection({ preparation: "worktree", checkpointScopes: 1 }) }),
    ).toEqual(shown);
    expect(read({ projection: projection({ preparation: "worktree" }) })).toEqual(nothing);
    expect(read({ projection: projection({ fork: "failed", checkpointScopes: 1 }) })).toEqual(
      nothing,
    );
    expect(read({ projection: projection({}), offered: false })).toEqual(nothing);
    expect(read({})).toEqual(nothing);
  });
});
