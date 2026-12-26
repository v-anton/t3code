import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-17T00:00:00.000Z",
  models: [
    { slug: modelSelection.model, name: modelSelection.model, isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const alphaId = ProjectId.make("project:alpha");
const betaId = ProjectId.make("project:beta");
const parentThreadId = ThreadId.make("thread:alpha-parent");
const scope: McpInvocationScope = {
  environmentId: McpToolkitSupport.defaultEnvironmentDescriptor.environmentId,
  requestNamespace: "session:alpha-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "session",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  GitVcsDriver.GitVcsDriver.pipe(
    Effect.flatMap((driver) => driver.execute({ operation: "delegate-workspace-test", cwd, args })),
    Effect.map((result) => result.stdout.trim()),
  );

const makeLayer = Layer.suspend(() =>
  OrchestratorMcpService.layer.pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-delegate-workspace-",
        name: "delegate-workspace",
        adapterRegistry: ProviderAdapterRegistry.layerSingle(
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver,
            model: modelSelection.model,
            cwd: "/",
            capabilities: ClaudeProviderCapabilities,
            turns: [],
          }),
        ),
        providerRegistry: ProviderRegistryMock.layer([provider]),
      }),
    ),
  ),
);

/** A parent running in repository alpha, with an uncommitted file, beside a second repository. */
const twoProjects = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-delegate-workspace-" }),
  );
  const [alpha, beta] = [path.join(root, "alpha"), path.join(root, "beta")];
  for (const [projectId, workspaceRoot] of [
    [alphaId, alpha],
    [betaId, beta],
  ] as const) {
    yield* fs.makeDirectory(workspaceRoot);
    yield* git(workspaceRoot, "init", "-b", "main");
    yield* git(workspaceRoot, "config", "user.email", "delegate@example.test");
    yield* git(workspaceRoot, "config", "user.name", "Delegate");
    yield* git(workspaceRoot, "commit", "--allow-empty", "-m", projectId);
    yield* projects.create({
      commandId: CommandId.make(`create:${projectId}`),
      projectId,
      title: projectId,
      workspaceRoot,
    });
  }
  yield* fs.writeFileString(path.join(alpha, "draft.txt"), "uncommitted");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-parent"),
    threadId: parentThreadId,
    projectId: alphaId,
    title: "Parent",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("start-parent"),
    threadId: parentThreadId,
    messageId: MessageId.make("message:start-parent"),
    text: "Delegate",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  const delegate = (input: Omit<OrchestratorMcpDelegateTaskInput, "task">) =>
    service.delegateTask(scope, { task: "Audit the parser.", ...input });
  /** The child once its workspace is ready, or has failed to be. */
  const settledWorkspace = (childThreadId: ThreadId) =>
    orchestrator.streamStoredEventsFrom({ threadId: childThreadId, eventType: "run.updated" }).pipe(
      Stream.filter(
        ({ event }) => event.type === "run.updated" && event.payload.status !== "preparing",
      ),
      Stream.runHead,
      Effect.andThen(orchestrator.getThreadProjection(childThreadId)),
    );
  return { fs, path, root, alpha, beta, delegate, settledWorkspace };
});

it.live("runs a delegated task in the checkout it asked for, without touching its parent's", () =>
  Effect.gen(function* () {
    const { path, root, alpha, beta, delegate, settledWorkspace } = yield* twoProjects;
    const alphaStatus = yield* git(alpha, "status", "--porcelain");
    const target = { projectId: betaId };
    const betaMain = yield* git(beta, "rev-parse", "main");
    yield* git(beta, "worktree", "add", "-b", "release", path.join(root, "beta-release"));
    yield* git(path.join(root, "beta-release"), "commit", "--allow-empty", "-m", "release");
    const release = yield* git(beta, "rev-parse", "release");

    const atRoot = yield* delegate({ target });
    const rootChild = yield* settledWorkspace(atRoot.childThreadId!);
    assert.equal(rootChild.thread.projectId, betaId);
    assert.isNull(rootChild.thread.worktreePath);
    assert.equal(rootChild.thread.lineage.parentThreadId, parentThreadId);

    for (const [input, base] of [
      [{ target, isolation: "worktree" }, betaMain],
      [{ target, workspaceStrategy: { type: "worktree", baseRef: "release" } }, release],
    ] as const) {
      const child = yield* settledWorkspace((yield* delegate(input)).childThreadId!);
      const checkout = child.thread.worktreePath!;
      assert.equal(
        yield* git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"),
        path.join(beta, ".git"),
      );
      assert.equal(yield* git(checkout, "rev-parse", "HEAD"), base);
    }

    const joined = yield* delegate({
      target,
      workspaceStrategy: {
        type: "existing_worktree",
        worktreePath: path.join(root, "beta-release"),
      },
    });
    assert.equal(
      (yield* settledWorkspace(joined.childThreadId!)).thread.worktreePath,
      path.join(root, "beta-release"),
    );

    for (const [input, reason] of [
      [
        { target, workspaceStrategy: { type: "existing_worktree", worktreePath: alpha } },
        /one of the project's git worktrees/,
      ],
      [{ target, workspaceStrategy: { type: "worktree", baseRef: "gone" } }, /No task was started/],
      [{ isolation: "worktree", workspaceStrategy: { type: "root" } }, /contradicts/],
      [{ isolation: "shared", workspaceStrategy: { type: "worktree" } }, /contradicts/],
      [{ target: { projectId: ProjectId.make("project:none") } }, /was not found/],
    ] as const)
      assert.match((yield* Effect.flip(delegate(input))).message, reason);

    assert.equal(yield* git(alpha, "status", "--porcelain"), alphaStatus);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.fresh(makeLayer).pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.live("a delegated task whose checkout cannot be made ends as failed, with Git's reason", () =>
  Effect.gen(function* () {
    const { fs, path, beta, delegate } = yield* twoProjects;
    // A file where Git keeps its worktrees passes every check but `git worktree add`.
    yield* fs.writeFileString(path.join(beta, ".git", "worktrees"), "");
    const started = yield* delegate({
      target: { projectId: betaId },
      isolation: "worktree",
      clientRequestId: "broken",
    });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ended = yield* orchestrator
      .streamStoredEventsFrom({ threadId: parentThreadId, eventType: "subagent.updated" })
      .pipe(
        Stream.filterMap(({ event }) =>
          event.type === "subagent.updated" && event.payload.completedAt !== null
            ? Result.succeed(event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
      );
    assert.equal(ended.pipe(Option.getOrThrow).status, "failed");
    assert.match(ended.pipe(Option.getOrThrow).result ?? "", /worktree/);
    const retried = yield* delegate({
      target: { projectId: betaId },
      isolation: "worktree",
      clientRequestId: "broken",
    });
    assert.equal(retried.childThreadId, started.childThreadId);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.fresh(makeLayer).pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);

it.live("a task delegated to Scratch gets a folder of its own", () =>
  Effect.gen(function* () {
    const { delegate, settledWorkspace } = yield* twoProjects;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const { projectId } = yield* folders.ensureScratchProject;
    const child = yield* settledWorkspace(
      (yield* delegate({ target: { projectId }, isolation: "worktree" })).childThreadId!,
    );
    const root = yield* folders.scratchRoot;
    assert.isTrue(root._tag === "Some" && child.thread.worktreePath?.startsWith(root.value));
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.fresh(makeLayer).pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
