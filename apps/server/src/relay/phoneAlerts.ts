import { ForwardCompatibleArray, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RelayAgentAwarenessPhase } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { AGENT_ACTIVITY_ALERTS_SECRET } from "../cloud/config.ts";

/**
 * A state phones alert on: a request the thread waits on, or a run's result. A request's record
 * lives until the request ends, and a result's until the next run, even while the thread shows
 * something else. So phones are told once however often the publish is held, retried or cut short
 * by a restart.
 */
export interface PhoneAlert {
  readonly phase: RelayAgentAwarenessPhase;
  /** The request or run behind the state. */
  readonly sourceId: string | null;
  /** From when the owner could see it, in epoch ms. A restart forgets who saw what before it. */
  since: number;
  /** The relay rejects an id it already applied, so a retry that reuses it cannot alert twice. */
  proofId: string;
  /**
   * - `confirming`: a completion that a continuation may still replace.
   * - `owed`: phones have not been told, because the owner is present or the relay has not answered.
   * - `told`: the relay has it.
   * - `read`: a result the owner saw here first, so phones are never told.
   */
  status: "confirming" | "owed" | "told" | "read";
  /** The state's time as last sent. Null after a restart. */
  sentUpdatedAt: string | null;
}

const SavedPhoneAlerts = Schema.fromJsonString(
  ForwardCompatibleArray(
    Schema.Struct({
      threadId: ThreadId,
      phase: RelayAgentAwarenessPhase,
      sourceId: Schema.NullOr(Schema.String),
      proofId: Schema.String,
      status: Schema.Literals(["confirming", "owed", "told", "read"]),
    }),
  ),
);
const decodeSavedPhoneAlerts = Schema.decodeUnknownOption(SavedPhoneAlerts);
const encodeSavedPhoneAlerts = Schema.encodeEffect(SavedPhoneAlerts);

export const isWaitingPhase = (phase: RelayAgentAwarenessPhase | undefined): boolean =>
  phase === "waiting_for_approval" || phase === "waiting_for_input";

export const isResultPhase = (phase: RelayAgentAwarenessPhase | undefined): boolean =>
  phase === "completed" || phase === "failed";

/** Phones have not been told, and still have to be unless the thread moves on. */
export const isUntold = (alert: PhoneAlert): boolean =>
  alert.status === "confirming" || alert.status === "owed";

/** One link's alerts by thread, saved so that a restart neither loses nor repeats one. */
export const makePhoneAlerts = Effect.fnUntraced(function* (
  pendingRemovals: ReadonlySet<ThreadId>,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const saved = yield* secrets.get(AGENT_ACTIVITY_ALERTS_SECRET).pipe(
    Effect.map(Option.flatMap((bytes) => decodeSavedPhoneAlerts(new TextDecoder().decode(bytes)))),
    Effect.map(Option.getOrElse((): typeof SavedPhoneAlerts.Type => [])),
    Effect.orElseSucceed((): typeof SavedPhoneAlerts.Type => []),
  );
  const loadedAt = yield* Clock.currentTimeMillis;
  const requests = new Map<ThreadId, PhoneAlert>();
  const results = new Map<ThreadId, PhoneAlert>();
  for (const { threadId, ...alert } of saved) {
    (isWaitingPhase(alert.phase) ? requests : results).set(threadId, {
      ...alert,
      since: loadedAt,
      sentUpdatedAt: null,
    });
  }

  // A told request keeps its id until it is answered: a restart publishes it again. A told or read
  // result matters only behind a request it can return from. A read one also matters while the
  // relay's card for it still has to clear.
  const isSaved = (threadId: ThreadId, alert: PhoneAlert) =>
    isWaitingPhase(alert.phase) ||
    isUntold(alert) ||
    requests.has(threadId) ||
    (alert.status === "read" && pendingRemovals.has(threadId));
  const encoded = Effect.suspend(() =>
    encodeSavedPhoneAlerts(
      [...requests, ...results].flatMap(([threadId, alert]) =>
        isSaved(threadId, alert) ? [{ threadId, ...alert }] : [],
      ),
    ),
  );
  let lastSaved = yield* encoded.pipe(Effect.orElseSucceed(() => ""));

  const save = encoded.pipe(
    Effect.flatMap((json) => {
      if (json === lastSaved) return Effect.void;
      return secrets
        .set(AGENT_ACTIVITY_ALERTS_SECRET, new TextEncoder().encode(json))
        .pipe(Effect.andThen(Effect.sync(() => (lastSaved = json))));
    }),
    Effect.catch((error) => Effect.logWarning("failed to save phone alerts", { error })),
  );

  const forgetAll = () => {
    requests.clear();
    results.clear();
  };

  return {
    requests,
    results,
    threadsWith: (matches: (alert: PhoneAlert) => boolean): ReadonlyArray<ThreadId> =>
      [...requests, ...results].flatMap(([threadId, alert]) => (matches(alert) ? [threadId] : [])),
    /** Writes only when something saved has changed. */
    save,
    clear: Effect.suspend(() => {
      forgetAll();
      return save;
    }),
    /** Removes the record even if a save is still under way. */
    forget: Effect.suspend(() => {
      forgetAll();
      lastSaved = "[]";
      return secrets.remove(AGENT_ACTIVITY_ALERTS_SECRET);
    }).pipe(Effect.catch((error) => Effect.logWarning("failed to clear phone alerts", { error }))),
  };
});
