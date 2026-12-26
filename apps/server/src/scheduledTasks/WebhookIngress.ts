// The one path for a request to a hook URL. A scheduled task's hook and a workflow's differ only in
// where they are found, where they log, and what they do with a request that was let in.
import {
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskWebhookSignature,
} from "@t3tools/contracts/scheduledTask";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as Metrics from "../observability/Metrics.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { redactHeaders, redactQuery, type WebhookRequest } from "./webhookTemplate.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";

/** `relayDeliveryId` and `receivedAt` only as the relay's signed proof gives them. */
export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
      /** The workflow run it started, or for a duplicate the one it had started. */
      readonly runId?: string;
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" }
  | { readonly _tag: "invalid"; readonly problem: string };

export class WebhookIngressError extends Schema.TaggedError<WebhookIngressError>()(
  "WebhookIngressError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The webhook delivery could not be checked or stored.";
  }
}

/** A request to a known hook with the right token. */
export interface WebhookDelivery {
  readonly id: ScheduledTaskWebhookDeliveryId;
  readonly request: WebhookTriggerRequest;
  /** When the relay took it, or now. Never later than now. */
  readonly receivedAt: DateTime.DateTime;
  readonly now: DateTime.DateTime;
  readonly signatureVerified: boolean;
}

export interface AdmittedWebhookDelivery extends WebhookDelivery {
  /**
   * Keeps the relay's next attempt at this delivery from being handled again. Run it in the
   * transaction that stores the outcome, and roll back when it is false: another attempt was first.
   */
  readonly claim: (runId?: string) => Effect.Effect<boolean, WebhookIngressError>;
  /** Claims it and stores `outcome` in one commit. False, storing nothing, as for `claim`. */
  readonly settle: <E>(
    outcome: Effect.Effect<void, E>,
    runId?: string,
  ) => Effect.Effect<boolean, E | WebhookIngressError>;
  /** The answer when another attempt was first. */
  readonly duplicate: Effect.Effect<WebhookTriggerResult, WebhookIngressError>;
  /** Gives back its place in the flood limit, which then counts only requests that were no use. */
  readonly refundFloodSlot: () => void;
}

export interface WebhookHook<E> {
  readonly id: string;
  readonly token: string;
  readonly enabled: boolean;
  readonly signature: ScheduledTaskWebhookSignature | null;
  /** Read for each delivery that needs it. Null when none is set, which refuses the delivery. */
  readonly secret: Effect.Effect<string | null, E>;
  readonly maxAgeMinutes: number | null;
  /** Writes the row of a delivery that was not let in. */
  readonly log: (
    delivery: WebhookDelivery,
    outcome: "rate_limited" | "disabled" | "rejected_signature" | "expired",
    error?: string,
  ) => Effect.Effect<void, E>;
  readonly admitted: (
    delivery: AdmittedWebhookDelivery,
  ) => Effect.Effect<WebhookTriggerResult, E | WebhookIngressError>;
}

const LOGGED_BODY_BYTES = 64 * 1024;
const encodeHeadersJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/** A request as a delivery log may keep it: no credential in a header or the query, a bounded body. */
export const loggedRequest = (request: WebhookTriggerRequest) => {
  const bodyTruncated = request.body.byteLength > LOGGED_BODY_BYTES;
  return {
    method: request.method,
    query: redactQuery(request.query),
    headersJson: encodeHeadersJson(redactHeaders(request.headers)),
    // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
    body: bodyTruncated
      ? new TextDecoder().decode(request.body.subarray(0, LOGGED_BODY_BYTES), { stream: true })
      : request.bodyText,
    bodyBytes: request.body.byteLength,
    bodyTruncated,
  };
};

const FLOOD_PER_MINUTE = 60;
// The relay's limit for one hook, kept here too: a tunnel's address can be called without the relay.
const RUNS_PER_MINUTE = 60;
const DUPLICATES_LOGGED_PER_MINUTE = 10;
// Longer than the relay holds a request.
const CLAIMS_KEPT = Duration.hours(48);

interface Slot {
  readonly at: number;
}

/** At most `limit` of something in any minute, for each hook. */
export const perMinute = (limit: number) => {
  const windows = new Map<
    string,
    { readonly slots: ReadonlyArray<Slot>; readonly refused: boolean }
  >();
  const recent = (hookId: string, at: number) =>
    (windows.get(hookId)?.slots ?? []).filter((slot) => at - slot.at < 60_000);
  return {
    isFull: (hookId: string, at: number) => recent(hookId, at).length >= limit,
    take: (hookId: string, slot: Slot): "taken" | "first_refused" | "refused" => {
      const slots = recent(hookId, slot.at);
      if (slots.length < limit) {
        windows.set(hookId, { slots: [...slots, slot], refused: false });
        return "taken";
      }
      const first = windows.get(hookId)?.refused !== true;
      windows.set(hookId, { slots, refused: true });
      return first ? "first_refused" : "refused";
    },
    giveBack: (hookId: string, slot: Slot) => {
      const window = windows.get(hookId);
      if (window === undefined) return;
      windows.set(hookId, { ...window, slots: window.slots.filter((taken) => taken !== slot) });
    },
    forget: (hookId: string) => {
      windows.delete(hookId);
    },
  };
};
type PerMinute = ReturnType<typeof perMinute>;

export class WebhookIngress extends Context.Service<
  WebhookIngress,
  {
    /**
     * Checks a request to a hook: policy, hook and token, an earlier attempt, the flood limit, off,
     * the signature over the raw bytes, age. Only then does the hook's own code see it. The result
     * is given once its outcome is stored.
     */
    readonly receive: <E>(
      request: WebhookTriggerRequest,
      find: Effect.Effect<Option.Option<WebhookHook<E>>, E>,
    ) => Effect.Effect<WebhookTriggerResult, E | WebhookIngressError>;
    /** The runs each hook may start. Here, so that reloading workflows does not reset it. */
    readonly runs: Pick<PerMinute, "take" | "isFull">;
    readonly loggedDuplicates: Pick<PerMinute, "take">;
    /** Drops the limits kept for a hook that was deleted. */
    readonly forget: (hookId: string) => void;
  }
>()("t3/scheduledTasks/WebhookIngress") {}

const outcomeOf = (result: WebhookTriggerResult) =>
  result._tag === "accepted" || result._tag === "rate_limited" ? result.outcome : result._tag;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;
  const random = yield* SecureRandom.SecureRandom;
  const blocked = ManagedPolicy.deniedBy(yield* ManagedPolicy.ManagedPolicy, "webhookTasks");

  const floods = perMinute(FLOOD_PER_MINUTE);
  const runs = perMinute(RUNS_PER_MINUTE);
  const loggedDuplicates = perMinute(DUPLICATES_LOGGED_PER_MINUTE);

  const failed = <E>(cause: E) => new WebhookIngressError({ cause });

  // The span is the caller's, one for each request.
  const check = Effect.fnUntraced(function* <E>(
    request: WebhookTriggerRequest,
    find: Effect.Effect<Option.Option<WebhookHook<E>>, E>,
  ): Effect.fn.Return<WebhookTriggerResult, E | WebhookIngressError> {
    if (blocked !== undefined) return { _tag: "blocked_by_policy" };
    const found = yield* find;
    // A wrong token reads the same as an unknown hook, so the URL does not say which exist.
    if (
      Option.isNone(found) ||
      !(yield* constantTimeEquals(request.token, found.value.token).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError(failed),
      ))
    ) {
      return { _tag: "not_found" };
    }
    const hook = found.value;
    const now = yield* DateTime.now;
    const receivedAt = DateTime.min(
      Option.getOrElse(DateTime.make(request.receivedAt ?? now), () => now),
      now,
    );
    if (request.receivedAt !== undefined) {
      const heldMs = DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
      yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
    }
    const relayId = request.relayDeliveryId;
    const delivery: WebhookDelivery = {
      id: ScheduledTaskWebhookDeliveryId.make(
        relayId === undefined
          ? `delivery:${yield* random.uuidV4().pipe(Effect.mapError(failed))}`
          : `delivery:relay:${relayId}`,
      ),
      request,
      receivedAt,
      now,
      signatureVerified: false,
    };

    // Kept apart from the delivery logs, which are trimmed sooner.
    const claimed =
      relayId === undefined
        ? Effect.succeed([])
        : sql<{ run_id: string | null }>`
            SELECT run_id FROM scheduled_task_webhook_relay_deliveries
            WHERE relay_delivery_id = ${relayId}
          `.pipe(Effect.mapError(failed));
    const duplicate = Effect.map(claimed, ([claim]): WebhookTriggerResult => ({
      _tag: "accepted",
      deliveryId: delivery.id,
      outcome: "duplicate",
      ...(typeof claim?.run_id === "string" ? { runId: claim.run_id } : {}),
    }));
    if ((yield* claimed).length > 0) return yield* duplicate;
    const claim = Effect.fnUntraced(function* (runId: string | undefined) {
      if (relayId === undefined) return true;
      yield* sql`
          DELETE FROM scheduled_task_webhook_relay_deliveries
          WHERE seen_at < ${DateTime.formatIso(DateTime.subtractDuration(now, CLAIMS_KEPT))}
        `;
      const taken = yield* sql`
          INSERT INTO scheduled_task_webhook_relay_deliveries
            (relay_delivery_id, task_id, seen_at, run_id)
          VALUES (${relayId}, ${hook.id}, ${DateTime.formatIso(now)}, ${runId ?? null})
          ON CONFLICT (relay_delivery_id) DO NOTHING
          RETURNING relay_delivery_id
        `;
      return taken.length > 0;
    }, Effect.mapError(failed));

    // Before the work of checking a signature and writing a refusal. The relay holds a delivery
    // that was refused here and sends it again, so it is not claimed.
    const slot = { at: DateTime.toEpochMillis(now) };
    const flood = floods.take(hook.id, slot);
    if (flood !== "taken") {
      if (flood === "first_refused") yield* hook.log(delivery, "rate_limited");
      return { _tag: "rate_limited", outcome: "rate_limited" };
    }

    const settle = <E2>(outcome: Effect.Effect<void, E2>, runId?: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            if (!(yield* claim(runId))) return false;
            yield* outcome;
            return true;
          }),
        )
        .pipe(Effect.mapError((cause) => (SqlError.isSqlError(cause) ? failed(cause) : cause)));
    const refuse = Effect.fnUntraced(function* (
      outcome: "disabled" | "rejected_signature" | "expired",
      as: WebhookDelivery,
      error?: string,
    ): Effect.fn.Return<WebhookTriggerResult, E | WebhookIngressError> {
      return (yield* settle(hook.log(as, outcome, error))) ? { _tag: outcome } : yield* duplicate;
    });

    if (!hook.enabled) return yield* refuse("disabled", delivery);
    if (hook.signature !== null) {
      const secret = yield* hook.secret;
      if (secret === null) {
        return yield* refuse("rejected_signature", delivery, "The signing secret is not set.");
      }
      const verified = yield* verifyWebhookSignature({
        signature: hook.signature,
        secret,
        headers: request.headers,
        body: request.body,
      }).pipe(Effect.provideService(Mac.Mac, mac));
      if (!verified) return yield* refuse("rejected_signature", delivery);
    }
    const checked = { ...delivery, signatureVerified: hook.signature !== null };
    if (
      hook.maxAgeMinutes !== null &&
      DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) > hook.maxAgeMinutes * 60_000
    ) {
      return yield* refuse("expired", checked);
    }
    return yield* hook.admitted({
      ...checked,
      claim,
      settle,
      duplicate,
      refundFloodSlot: () => floods.giveBack(hook.id, slot),
    });
  });

  return WebhookIngress.of({
    receive: Effect.fnUntraced(
      function* <E>(
        request: WebhookTriggerRequest,
        find: Effect.Effect<Option.Option<WebhookHook<E>>, E>,
      ) {
        const source = request.relayDeliveryId === undefined ? "direct" : "relay";
        yield* Effect.annotateCurrentSpan({
          "scheduled_task.webhook.method": request.method,
          "scheduled_task.webhook.body_bytes": request.body.byteLength,
          "scheduled_task.webhook.source": source,
        });
        const observe = (outcome: string) =>
          Effect.annotateCurrentSpan({ "scheduled_task.webhook.outcome": outcome }).pipe(
            Effect.andThen(Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source })),
          );
        return yield* check(request, find).pipe(
          Effect.tap((result) => observe(outcomeOf(result))),
          Effect.tapError(() => observe("error")),
        );
      },
      Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
    ),
    runs,
    loggedDuplicates,
    forget: (hookId) => {
      for (const window of [floods, runs, loggedDuplicates]) window.forget(hookId);
    },
  });
});

export const layer = Layer.effect(WebhookIngress, make);
