import type { GuestMessageId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MilestoneActor, MilestoneEvent } from "@t3tools/contracts/milestones";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as MilestoneHub from "./MilestoneHub.ts";
import { envelope, inputKind, turnMilestone } from "./turnMilestone.ts";

/** Turns orchestration events into thread, guest and pull request watch milestones. */
export class OrchestrationMilestones extends Context.Service<
  OrchestrationMilestones,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/milestones/OrchestrationMilestones") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const hub = yield* MilestoneHub.MilestoneHub;
  // A record updated again after a restart is not news unless its change is from after it.
  const since = yield* DateTime.now;
  const isNew = (at: DateTime.Utc | string) =>
    DateTime.isGreaterThanOrEqualTo(typeof at === "string" ? DateTime.makeUnsafe(at) : at, since);
  /** Each thread's waiting guest messages, so a resolution is told once and a closed link is seen. */
  const guestPending = new Map<ThreadId, Map<GuestMessageId, GuestShareId>>();

  const guestMilestones = (
    thread: OrchestrationV2AppThread,
    occurredAt: DateTime.Utc,
  ): ReadonlyArray<MilestoneEvent> => {
    const share = thread.guestShare ?? null;
    const before = guestPending.get(thread.id) ?? new Map<GuestMessageId, GuestShareId>();
    const pending = new Map<GuestMessageId, GuestShareId>();
    const out: Array<MilestoneEvent> = [];
    const resolved = (
      shareId: GuestShareId,
      guestMessageId: GuestMessageId,
      resolution: "sent" | "dismissed" | "closed",
    ) =>
      out.push({
        ...envelope(`thread.guest_request_resolved:${guestMessageId}`, thread, occurredAt, {
          type: "user",
        }),
        type: "thread.guest_request_resolved",
        shareId,
        guestMessageId,
        resolution,
      });
    if (share !== null) {
      const guest: MilestoneActor = {
        type: "guest",
        id: share.id,
        ...(share.guestName === null ? {} : { label: share.guestName }),
      };
      for (const message of share.messages) {
        if (message.status !== "pending") {
          if (before.has(message.id)) resolved(share.id, message.id, message.status);
          continue;
        }
        pending.set(message.id, share.id);
        if (before.has(message.id) || !isNew(message.submittedAt)) continue;
        out.push({
          ...envelope(`thread.guest_request:${message.id}`, thread, occurredAt, guest),
          type: "thread.guest_request",
          shareId: share.id,
          guestMessageId: message.id,
        });
      }
    }
    // Gone from the share without an answer: the link was closed or replaced.
    for (const [guestMessageId, shareId] of before) {
      if (share?.messages.some((message) => message.id === guestMessageId) !== true) {
        resolved(shareId, guestMessageId, "closed");
      }
    }
    if (pending.size === 0) guestPending.delete(thread.id);
    else guestPending.set(thread.id, pending);
    return out;
  };

  // Runs for every domain event, token deltas included; most return before reading anything.
  const handle: OrchestrationMilestones["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      const out: Array<MilestoneEvent> = [];
      const turn = turnMilestone(event);
      if (turn !== undefined) {
        if (!isNew(turn.at)) return;
        return yield* hub.publish(turn.of(yield* projections.getThread(event.threadId)));
      }
      switch (event.type) {
        case "runtime-request.updated": {
          const request = event.payload;
          const kind = inputKind(request.kind);
          if (kind === null || request.status === "pending") return;
          const at = request.resolvedAt ?? event.occurredAt;
          if (!isNew(at)) return;
          const thread = yield* projections.getThread(event.threadId);
          out.push({
            ...envelope(`thread.input_resolved:${request.id}`, thread, at, {
              type: request.status === "resolved" ? "user" : "system",
            }),
            type: "thread.input_resolved",
            requestId: request.id,
            kind,
            resolution: request.status,
          });
          break;
        }
        case "thread.guest-share-updated":
          out.push(...guestMilestones(event.payload, event.occurredAt));
          break;
        // Archiving and deleting end the link without a guest-share update.
        case "thread.archived":
        case "thread.deleted":
          out.push(...guestMilestones({ ...event.payload, guestShare: null }, event.occurredAt));
          break;
        default:
          return;
      }
      yield* Effect.forEach(out, hub.publish, { discard: true });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("deriving a milestone failed", { threadId: event.threadId, cause }),
        ),
      ),
  );

  const start: OrchestrationMilestones["Service"]["start"] = Effect.fn(
    "OrchestrationMilestones.start",
  )(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration milestone stream failed", { cause }),
        ),
      ),
    );
  });

  return OrchestrationMilestones.of({ start, handle });
});

export const layer = Layer.effect(OrchestrationMilestones, make);
