// What the server keeps for workflows' hooks beside their URLs: the secrets their requests are
// signed with, and the log of their deliveries. Neither needs a workflow loaded.
import type { WorkflowHookDelivery, WorkflowHookRequest } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { loggedRequest, type WebhookDelivery } from "../scheduledTasks/WebhookIngress.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";

// As for a scheduled task: what is no news has rows of its own, so it never pushes out the rest.
const ROWS_KEPT = 50;
const REPEAT_ROWS_KEPT = 20;

const secretKey = (name: string) => `workflow-hook-secret-${name}`;
const decodeHeaders = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

interface DeliveryRow {
  readonly delivery_id: string;
  readonly workflow: string;
  readonly hook: string;
  readonly received_at: string;
  readonly method: string;
  readonly body_bytes: number;
  readonly outcome: WorkflowHookDelivery["outcome"];
  readonly signature_verified: number;
  readonly run_id: string | null;
  readonly error: string | null;
}
interface RequestRow extends DeliveryRow {
  readonly query: string;
  readonly headers_json: string;
  readonly body: string;
  readonly body_truncated: number;
}

const toDelivery = (row: DeliveryRow): WorkflowHookDelivery => ({
  id: row.delivery_id,
  workflow: row.workflow,
  hook: row.hook,
  receivedAt: row.received_at,
  method: row.method,
  bodyBytes: Number(row.body_bytes),
  outcome: row.outcome,
  signatureVerified: Number(row.signature_verified) === 1,
  runId: row.run_id,
  error: row.error,
});

export class WorkflowHooks extends Context.Service<
  WorkflowHooks,
  {
    /** The signing secret of this name, or null when none is set. Only for checking a signature. */
    readonly secret: (
      name: string,
    ) => Effect.Effect<string | null, ServerSecretStore.SecretStoreError>;
    readonly setSecret: (
      name: string,
      value: string,
    ) => Effect.Effect<void, ServerSecretStore.SecretStoreError>;
    readonly removeSecret: (
      name: string,
    ) => Effect.Effect<void, ServerSecretStore.SecretStoreError>;
    /** Writes the row of a delivery. An attempt the relay repeats replaces its earlier one. */
    readonly log: (entry: {
      readonly workflow: string;
      readonly hook: string;
      readonly delivery: WebhookDelivery;
      readonly outcome: WorkflowHookDelivery["outcome"];
      readonly runId?: string | undefined;
      readonly error?: string | undefined;
    }) => Effect.Effect<void>;
    /** Newest first. */
    readonly deliveries: (filter: {
      readonly workflow?: string | undefined;
      readonly hook?: string | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<WorkflowHookDelivery>>;
    readonly delivery: (id: string) => Effect.Effect<
      Option.Option<{
        readonly delivery: WorkflowHookDelivery;
        readonly request: WorkflowHookRequest;
      }>
    >;
  }
>()("t3/workflows/WorkflowHooks") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;

  return WorkflowHooks.of({
    secret: Effect.fn("WorkflowHooks.secret")(function* (name) {
      const stored = yield* secrets.get(secretKey(name));
      return Option.match(stored, {
        onNone: () => null,
        onSome: (bytes) => (bytes.byteLength === 0 ? null : new TextDecoder().decode(bytes)),
      });
    }),
    setSecret: Effect.fn("WorkflowHooks.setSecret")(function* (name, value) {
      yield* secrets.set(secretKey(name), new TextEncoder().encode(value));
    }),
    removeSecret: Effect.fn("WorkflowHooks.removeSecret")(function* (name) {
      yield* secrets.remove(secretKey(name));
    }),
    log: Effect.fn("WorkflowHooks.log")(
      function* ({ workflow, hook, delivery, outcome, runId, error }) {
        const logged = loggedRequest(delivery.request);
        // A sender such as GitHub repeats the hook's own URL in what it sends.
        const [query, headersJson, body] = [logged.query, logged.headersJson, logged.body].map(
          withoutWebhookUrlToken,
        );
        yield* sql`
          INSERT INTO workflow_hook_deliveries (
            delivery_id, workflow, hook, received_at, method, query, headers_json, body,
            body_bytes, body_truncated, outcome, signature_verified, run_id, error
          ) VALUES (
            ${delivery.id}, ${workflow}, ${hook}, ${DateTime.formatIso(delivery.receivedAt)},
            ${logged.method}, ${query}, ${headersJson}, ${body}, ${logged.bodyBytes},
            ${logged.bodyTruncated ? 1 : 0}, ${outcome}, ${delivery.signatureVerified ? 1 : 0},
            ${runId ?? null}, ${error ?? null}
          )
          ON CONFLICT (delivery_id) DO UPDATE SET
            outcome = excluded.outcome,
            signature_verified = excluded.signature_verified,
            run_id = excluded.run_id,
            error = excluded.error
        `;
        const repeat = outcome === "duplicate" || outcome === "rate_limited";
        yield* sql`
          DELETE FROM workflow_hook_deliveries WHERE delivery_id IN (
            SELECT delivery_id FROM workflow_hook_deliveries
            WHERE workflow = ${workflow} AND hook = ${hook}
              AND (outcome IN ('duplicate', 'rate_limited')) = ${repeat ? 1 : 0}
            ORDER BY received_at DESC, rowid DESC
            LIMIT -1 OFFSET ${repeat ? REPEAT_ROWS_KEPT : ROWS_KEPT}
          )
        `;
      },
      (effect) => Effect.orDie(sql.withTransaction(effect)),
    ),
    deliveries: Effect.fn("WorkflowHooks.deliveries")(function* ({ workflow, hook, limit }) {
      const rows = yield* sql<DeliveryRow>`
        SELECT delivery_id, workflow, hook, received_at, method, body_bytes, outcome,
          signature_verified, run_id, error
        FROM workflow_hook_deliveries
        WHERE ${sql.and([
          ...(workflow === undefined ? [] : [sql`workflow = ${workflow}`]),
          ...(hook === undefined ? [] : [sql`hook = ${hook}`]),
        ])}
        ORDER BY received_at DESC, rowid DESC LIMIT ${limit ?? -1}
      `.pipe(Effect.orDie);
      return rows.map(toDelivery);
    }),
    delivery: Effect.fn("WorkflowHooks.delivery")(function* (id) {
      const rows = yield* sql<RequestRow>`
        SELECT * FROM workflow_hook_deliveries WHERE delivery_id = ${id}
      `.pipe(Effect.orDie);
      return Option.map(Option.fromNullishOr(rows[0]), (row) => ({
        delivery: toDelivery(row),
        request: {
          query: row.query,
          headers: Option.getOrElse(decodeHeaders(row.headers_json), () => ({})),
          body: row.body,
          bodyTruncated: Number(row.body_truncated) === 1,
        },
      }));
    }),
  });
});

export const layer = Layer.effect(WorkflowHooks, make);
