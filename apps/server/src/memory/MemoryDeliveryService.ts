import type {
  MemoryId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { isSlashCommandMessage } from "../orchestration-v2/ContextHandoffDelivery.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { renderMemoryHints } from "./memoryManifest.ts";
import { exportMemoryMarkdown, resolveMemoryProject } from "./memoryScope.ts";
import * as MemoryService from "./MemoryService.ts";
import { clipText, extractSearchTerms } from "./memoryText.ts";

interface MemoryDeliveryTarget {
  readonly thread: OrchestrationV2AppThread;
  readonly providerThreadId: ProviderThreadId;
  readonly providerInstanceId: ProviderInstanceId;
}

/**
 * The one place that decides what universal memory an agent sees, and when. Both `prepare` calls
 * answer `{}` when memory is off for the thread or unavailable, so a turn never waits on or fails
 * over a memory.
 */
export class MemoryDeliveryService extends Context.Service<
  MemoryDeliveryService,
  {
    readonly prepareSession: (
      input: MemoryDeliveryTarget,
    ) => Effect.Effect<
      ProviderAdapter.ProviderAdapterMemory &
        Pick<ProviderAdapter.ProviderAdapterOpenSessionInput, "onNativeMemoryCapture">
    >;
    /** Each hint goes out once per native context. A resumed turn and a slash command get none. */
    readonly prepareTurn: (
      input: MemoryDeliveryTarget & { readonly prompt: string; readonly resume?: boolean },
    ) => Effect.Effect<
      ProviderAdapter.ProviderAdapterMemory &
        Pick<ProviderAdapter.ProviderAdapterTurnInput, "memoryHints">
    >;
    /** Call when the native context lost what was delivered: replaced, compacted or rolled back. */
    readonly invalidateProviderThread: (providerThreadId: ProviderThreadId) => Effect.Effect<void>;
  }
>()("t3/memory/MemoryDeliveryService") {}

const MAX_DELIVERIES = 1_000;
const MAX_HINTS_PER_TURN = 2;
// "continue" and "yes, do it" match memories by accident.
const MIN_PROMPT_TERMS = 2;

/** Memories are the user's own: never for a guest's thread, nor a child that has its own brief. */
export const isThreadEligibleForMemory = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom" | "guestShare">,
): boolean =>
  isListedThreadLineage(thread.lineage) &&
  !isDelegatedAppThread(thread) &&
  thread.guestShare == null;

/** What one native context was given. */
interface Delivery {
  readonly projectId: ProjectId;
  readonly project: { readonly scopeKey: string; readonly cwdPath?: string };
  readonly manifest: string | undefined;
  readonly deliveredIds: Set<MemoryId>;
}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const memories = yield* MemoryService.MemoryService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const scopeContext = yield* Effect.context<
    | Effect.Services<ReturnType<typeof resolveMemoryProject>>
    | Effect.Services<ReturnType<typeof exportMemoryMarkdown>>
  >();
  // Least recently used first. Lost on restart, when a resumed native context gets a new index.
  const deliveries = new Map<ProviderThreadId, Delivery>();

  const memorySettings = Effect.fn("MemoryDeliveryService.memorySettings")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    if (!isThreadEligibleForMemory(thread)) return undefined;
    const { memory } = resolveProjectSettings(
      yield* settings.getSettings,
      thread.projectId,
    ).settings;
    // The setting comes first, so a thread costs no lookup while memory is off.
    return memory.enabled && !(yield* memories.isThreadOptedOut(thread.id)) ? memory : undefined;
  });

  const deliveryFor = Effect.fn("MemoryDeliveryService.deliveryFor")(function* ({
    thread: { projectId },
    providerThreadId,
  }: MemoryDeliveryTarget) {
    let delivery = deliveries.get(providerThreadId);
    if (delivery?.projectId !== projectId) {
      const project = yield* resolveMemoryProject(projectId).pipe(Effect.provide(scopeContext));
      if (project === undefined) return undefined;
      const manifest = yield* memories.buildSessionManifest(project);
      delivery = { projectId, project, manifest: manifest?.text, deliveredIds: new Set() };
    }
    deliveries.delete(providerThreadId);
    deliveries.set(providerThreadId, delivery);
    for (const oldest of deliveries.keys()) {
      if (deliveries.size <= MAX_DELIVERIES) break;
      deliveries.delete(oldest);
    }
    return delivery;
  });

  const prepare = Effect.fn("MemoryDeliveryService.prepare")(function* (
    target: MemoryDeliveryTarget,
  ) {
    const memory = yield* memorySettings(target.thread);
    if (memory === undefined) return undefined;
    const delivery = yield* deliveryFor(target);
    if (delivery === undefined) return undefined;
    return {
      delivery,
      session: {
        memoryEnabled: true,
        nativeMemoryMode:
          memory.providerNativeModes[target.providerInstanceId] ?? memory.nativeMode,
        ...(delivery.manifest === undefined ? {} : { memoryManifest: delivery.manifest }),
      },
    };
  });

  const skipMemory = (target: MemoryDeliveryTarget) => (cause: unknown) =>
    Effect.logWarning("Continued without universal memory", {
      threadId: target.thread.id,
      providerThreadId: target.providerThreadId,
      cause,
    }).pipe(Effect.as({}));

  // The session can outlive the setting, the thread's own choice, a guest share or a project
  // change, so each capture checks again.
  const makeNativeCaptureHandler = (threadId: ThreadId) =>
    Effect.fn("MemoryDeliveryService.captureNativeMemory")(
      function* (captured: ProviderAdapter.ProviderNativeMemoryCapture) {
        const thread = yield* projections.findThread(threadId);
        if (thread === null || (yield* memorySettings(thread)) === undefined) return;
        const title = clipText(captured.subject, 120);
        const summary = clipText(captured.fact, 240);
        const project = yield* resolveMemoryProject(thread.projectId);
        if (title === "" || summary === "" || project === undefined) return;
        const activeRunId = (yield* projections.getThreadShell(threadId))?.activeRunId ?? null;
        const run =
          activeRunId === null ? undefined : yield* projections.getRun(threadId, activeRunId);
        const details = [
          captured.fact,
          ...(captured.reason?.trim() ? [`Reason: ${captured.reason}`] : []),
          ...(captured.citations?.trim() ? [`Citations: ${captured.citations}`] : []),
        ];
        const { outcome } = yield* memories.save(
          {
            scope: { type: "project", scopeKey: project.scopeKey },
            kind: "fact",
            title,
            summary,
            body: clipText(details.join("\n\n"), 4_000),
            origin: "copilot_hook",
            provenance: { threadId, runId: run?.id ?? null, runOrdinal: run?.ordinal ?? null },
          },
          { actor: "agent" },
        );
        if (outcome === "rejected_secret" || outcome === "skipped_rolled_back") {
          yield* Effect.logWarning("Did not keep a memory the provider stored", {
            threadId,
            outcome,
          });
          return;
        }
        yield* exportMemoryMarkdown(project.scopeKey);
      },
      Effect.provide(scopeContext),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not keep a memory the provider stored", { threadId, cause }),
      ),
    );

  return MemoryDeliveryService.of({
    prepareSession: Effect.fn("MemoryDeliveryService.prepareSession")(
      function* (input) {
        const prepared = yield* prepare(input);
        return prepared === undefined
          ? {}
          : {
              ...prepared.session,
              onNativeMemoryCapture: makeNativeCaptureHandler(input.thread.id),
            };
      },
      (effect, input) => Effect.catchCause(effect, skipMemory(input)),
    ),
    prepareTurn: Effect.fn("MemoryDeliveryService.prepareTurn")(
      function* (input) {
        const prepared = yield* prepare(input);
        if (prepared === undefined) return {};
        const { delivery, session } = prepared;
        if (
          input.resume === true ||
          isSlashCommandMessage({ role: "user", text: input.prompt }) ||
          extractSearchTerms(input.prompt).length < MIN_PROMPT_TERMS
        ) {
          return session;
        }
        const hints = yield* memories
          .selectTurnHints({
            query: input.prompt,
            ...delivery.project,
            excludeIds: delivery.deliveredIds,
            maxHints: MAX_HINTS_PER_TURN,
          })
          .pipe(
            // The index is frozen, so a turn without hints must still carry it.
            Effect.catch((cause) => skipMemory(input)(cause).pipe(Effect.as([]))),
          );
        const memoryHints = renderMemoryHints(hints);
        if (memoryHints === undefined) return session;
        for (const { id } of hints) delivery.deliveredIds.add(id);
        return { ...session, memoryHints };
      },
      (effect, input) => Effect.catchCause(effect, skipMemory(input)),
    ),
    invalidateProviderThread: Effect.fn("MemoryDeliveryService.invalidateProviderThread")(
      (providerThreadId) =>
        Effect.sync(() => {
          deliveries.delete(providerThreadId);
        }),
    ),
  });
});

export const layer = Layer.effect(MemoryDeliveryService, make);
