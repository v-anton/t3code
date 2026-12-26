import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, MemoryId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MemoryRecord } from "@t3tools/contracts/memory";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as Story from "../../testkit/story/Story.ts";
import { makeAtomRuntime } from "../../testkit/story/Runner.ts";
import {
  countUnreviewedMemories,
  createMemoryEnvironmentAtoms,
  createMemoryStatusAtoms,
  filterMemories,
  isMemoryEnabledForEnvironment,
  isMemoryEnabledForProject,
  isMemoryUsedOnEnvironment,
  isThreadShellEligibleForMemory,
  type MemoryFilter,
  memoryManagerTargets,
  sortMemoriesForManager,
} from "./memory.ts";

const DAY = "2026-07-01T00:00:00.000Z";
const APP = "github.com/acme/app";

const memory = (id: string, fields: Partial<MemoryRecord> = {}): MemoryRecord => ({
  id: MemoryId.make(id),
  scope: { type: "global" },
  kind: "fact",
  pinned: false,
  title: `Title ${id}`,
  summary: `Summary ${id}`,
  body: `Body ${id}`,
  symbols: [],
  cues: [],
  status: "active",
  supersededBy: null,
  confidence: 1,
  reinforcements: 0,
  origin: "inline",
  provenance: { threadId: null, runId: null, runOrdinal: null },
  reviewedAt: null,
  createdAt: DAY,
  updatedAt: DAY,
  lastRecalledAt: null,
  ...fields,
});

const ids = (memories: ReadonlyArray<MemoryRecord>) => memories.map(({ id }) => id);

describe("memory settings", () => {
  it("follows a project's own choice over its environment's", () => {
    const on = ProjectId.make("project-on");
    const off = ProjectId.make("project-off");
    const config = (enabled: boolean) => ({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        memory: { ...DEFAULT_SERVER_SETTINGS.memory, enabled },
        projectSettingsOverrides: {
          [on]: { memoryEnabled: true },
          [off]: { memoryEnabled: false },
        },
      },
    });

    expect(isMemoryEnabledForEnvironment({ settings: DEFAULT_SERVER_SETTINGS })).toBe(false);
    expect(isMemoryEnabledForEnvironment(null)).toBe(false);
    expect(isMemoryEnabledForEnvironment(config(true))).toBe(true);
    expect(isMemoryUsedOnEnvironment({ settings: DEFAULT_SERVER_SETTINGS })).toBe(false);
    expect(isMemoryUsedOnEnvironment(config(false))).toBe(true);
    expect(isMemoryEnabledForProject(config(false), on)).toBe(true);
    expect(isMemoryEnabledForProject(config(true), off)).toBe(false);
    expect(isMemoryEnabledForProject(config(true), ProjectId.make("project-other"))).toBe(true);
  });
});

describe("memory over several environments", () => {
  const boxId = EnvironmentId.make("box");
  const laptopId = EnvironmentId.make("laptop");
  const app = ProjectId.make("app");
  const appWorktree = ProjectId.make("app-worktree");
  const environment = (environmentId: EnvironmentId, memoryProject: ProjectId | null) => ({
    environmentId,
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides:
          memoryProject === null ? {} : { [memoryProject]: { memoryEnabled: true } },
      },
    },
  });

  it("asks only the environments and threads that use memory", () => {
    const asked: string[] = [];
    const environments = [environment(boxId, app), environment(laptopId, null)];
    const status = createMemoryStatusAtoms({
      memory: {
        listMemories: ({ environmentId }) => {
          asked.push(`list ${environmentId}`);
          return Atom.make(
            AsyncResult.success({ memories: [], unreviewedCount: 3, scopeKey: null }),
          );
        },
        getThreadMemoryOptOut: ({ environmentId, input }) => {
          asked.push(`pause ${environmentId} ${input.threadId}`);
          return Atom.make(AsyncResult.success({ threadId: input.threadId, disabled: true }));
        },
      },
      serverConfigsAtom: Atom.make(
        new Map(environments.map((entry) => [entry.environmentId, entry.serverConfig])),
      ),
      connectedEnvironmentIdsAtom: Atom.make([boxId, laptopId]),
    });
    const registry = AtomRegistry.make();
    const paused = (environmentId: EnvironmentId, projectId: ProjectId) =>
      registry.get(
        status.threadPausedAtom({ environmentId, threadId: ThreadId.make("thread"), projectId }),
      );

    expect(registry.get(status.environmentIdsAtom)).toEqual([boxId]);
    expect(registry.get(status.newCountAtom)).toBe(3);
    expect(paused(boxId, app)).toBe(true);
    expect(paused(boxId, appWorktree)).toBeNull();
    expect(paused(laptopId, app)).toBeNull();
    expect(asked).toEqual(["list box", "pause box thread"]);
    registry.dispose();
  });

  it("lists a repository's checkouts on one environment once", () => {
    const targets = (
      environments: ReadonlyArray<ReturnType<typeof environment>>,
      checkouts: Parameters<typeof memoryManagerTargets>[1],
    ) =>
      memoryManagerTargets(environments, checkouts).map((target) => [
        target.environment.environmentId,
        target.projectId,
      ]);
    const checkouts = [
      { environmentId: boxId, id: app },
      { environmentId: boxId, id: appWorktree },
    ];
    const box = environment(boxId, app);
    const laptop = environment(laptopId, null);

    expect(targets([box, laptop], null)).toEqual([[boxId, null]]);
    expect(targets([laptop], null)).toEqual([[laptopId, null]]);
    expect(targets([box, laptop], checkouts)).toEqual([[boxId, app]]);
    expect(targets([laptop], checkouts)).toEqual([]);
  });
});

describe("memory lists", () => {
  const memories = [
    memory("tabs", { kind: "preference", pinned: true, title: "Indent with TABS" }),
    memory("retry", {
      kind: "pitfall",
      scope: { type: "project", scopeKey: APP },
      symbols: ["retryQueue"],
      cues: ["flaky upload"],
      reviewedAt: DAY,
    }),
    memory("gone", { status: "retracted", scope: { type: "project", scopeKey: APP } }),
    memory("folder", { scope: { type: "path", scopeKey: APP, pathPrefix: "apps/web" } }),
  ];

  it.each<[string, MemoryFilter, ReadonlyArray<string>]>([
    ["nothing", {}, ["tabs", "retry", "gone", "folder"]],
    ["blank text", { text: "  " }, ["tabs", "retry", "gone", "folder"]],
    ["every word, in any field and case", { text: "FLAKY retryqueue" }, ["retry"]],
    ["words that no memory has together", { text: "tabs retryqueue" }, []],
    ["scope", { scopeType: "project" }, ["retry", "gone"]],
    ["kind", { kind: "pitfall" }, ["retry"]],
    ["status", { status: "retracted" }, ["gone"]],
    ["pinned", { pinnedOnly: true }, ["tabs"]],
    ["unreviewed, which a removed memory never is", { unreviewedOnly: true }, ["tabs", "folder"]],
    ["filters together", { unreviewedOnly: true, scopeType: "path" }, ["folder"]],
  ])("filters by %s", (_name, filter, expected) => {
    expect(ids(filterMemories(memories, filter))).toEqual(expected);
  });

  it("counts the memories its unreviewed filter shows", () => {
    expect(countUnreviewedMemories(memories)).toBe(2);
    expect(countUnreviewedMemories([])).toBe(0);
  });

  it("sorts pinned memories first, then the latest change", () => {
    const sorted = sortMemoriesForManager([
      memory("old", { updatedAt: "2026-07-01T00:00:00.000Z" }),
      memory("b", { updatedAt: "2026-07-03T00:00:00.000Z" }),
      memory("a", { updatedAt: "2026-07-03T00:00:00.000Z" }),
      memory("pinned", { pinned: true, updatedAt: "2026-06-01T00:00:00.000Z" }),
    ]);

    expect(ids(sorted)).toEqual(["pinned", "a", "b", "old"]);
  });

  it("excludes subagents, side chats, workflow steps, delegated threads, and guest-shared threads", () => {
    const rootLineage = {
      parentThreadId: null,
      rootThreadId: ThreadId.make("root"),
      relationshipToParent: null,
    };
    const listed = { lineage: rootLineage, delegatedFrom: null };
    expect(isThreadShellEligibleForMemory(listed)).toBe(true);
    expect(isThreadShellEligibleForMemory(null)).toBe(false);
    expect(isThreadShellEligibleForMemory(listed, { id: "share" })).toBe(false);
    expect(
      isThreadShellEligibleForMemory({
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          rootThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
        },
        delegatedFrom: null,
      }),
    ).toBe(false);
    expect(
      isThreadShellEligibleForMemory({
        lineage: {
          parentThreadId: ThreadId.make("parent"),
          rootThreadId: ThreadId.make("parent"),
          relationshipToParent: null,
          sideChat: true,
        },
        delegatedFrom: null,
      }),
    ).toBe(false);
    expect(
      isThreadShellEligibleForMemory({
        lineage: rootLineage,
        delegatedFrom: {
          environmentId: EnvironmentId.make("remote"),
          threadId: ThreadId.make("parent"),
          title: "Delegated task",
        },
      }),
    ).toBe(false);
  });
});

describe("memory commands", () => {
  it.effect("refresh an open list and a thread's switch after a change", () => {
    const host = Story.Host.define("box", {
      label: "Box",
      httpBaseUrl: "https://box.example.test",
    });
    let stored = memory("one");
    let disabled = false;
    const threadId = "thread-1";

    return Story.make({ name: "memory-commands", hosts: [host] })(
      Story.do("serve memory RPCs", (state) =>
        Effect.sync(() => {
          const box = state.host(host);
          box.setRpcHandler(WS_METHODS.memoryList, ({ socket, request }) =>
            Effect.sync(() =>
              socket.sendExitSuccess(request.id, {
                memories: [stored],
                unreviewedCount: 1,
                scopeKey: null,
              }),
            ),
          );
          box.setRpcHandler(WS_METHODS.memoryUpdate, ({ socket, request }) =>
            Effect.sync(() => {
              stored = { ...stored, pinned: true };
              socket.sendExitSuccess(request.id, { outcome: "updated", memory: stored });
            }),
          );
          box.setRpcHandler(WS_METHODS.memoryGetThreadOptOut, ({ socket, request }) =>
            Effect.sync(() => socket.sendExitSuccess(request.id, { threadId, disabled })),
          );
          box.setRpcHandler(WS_METHODS.memorySetThreadOptOut, ({ socket, request }) =>
            Effect.sync(() => {
              disabled = true;
              socket.sendExitSuccess(request.id, { threadId, disabled });
            }),
          );
        }),
      ),
      Story.Client.registerBearer(host),
      Story.Client.awaitConnected(host),
      Story.do("change a memory and a thread's switch", (state) =>
        Effect.gen(function* () {
          const memories = createMemoryEnvironmentAtoms(yield* makeAtomRuntime(state));
          const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
            Effect.sync(() => value.dispose()),
          );
          const environmentId = EnvironmentId.make(host.environmentId);
          const list = memories.listMemories({ environmentId, input: {} });
          const optOut = memories.getThreadMemoryOptOut({
            environmentId,
            input: { threadId: ThreadId.make(threadId) },
          });
          const mount = <A>(atom: Atom.Atom<A>) =>
            Effect.acquireRelease(
              Effect.sync(() => registry.mount(atom)),
              (unmount) => Effect.sync(unmount),
            );
          yield* mount(list);
          yield* mount(optOut);
          const pinned = () =>
            AtomRegistry.toStream(registry, list).pipe(
              Stream.filter(AsyncResult.isSuccess),
              Stream.map((result) => result.value.memories[0]?.pinned),
            );
          const off = () =>
            AtomRegistry.toStream(registry, optOut).pipe(
              Stream.filter(AsyncResult.isSuccess),
              Stream.map((result) => result.value.disabled),
            );
          expect(yield* Stream.runHead(pinned())).toEqual(Option.some(false));
          expect(yield* Stream.runHead(off())).toEqual(Option.some(false));

          yield* memories.updateMemory.run(registry, {
            environmentId,
            input: { id: stored.id, pinned: true },
          });
          yield* memories.setThreadMemoryOptOut.run(registry, {
            environmentId,
            input: { threadId: ThreadId.make(threadId), disabled: true },
          });

          expect(yield* Stream.runHead(Stream.filter(pinned(), Boolean))).toEqual(
            Option.some(true),
          );
          expect(yield* Stream.runHead(Stream.filter(off(), Boolean))).toEqual(Option.some(true));
        }),
      ),
    );
  });
});
