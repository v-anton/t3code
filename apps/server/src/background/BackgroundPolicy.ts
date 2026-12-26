import type {
  BackgroundPolicySnapshot,
  BackgroundScope,
  ClientActivityLease,
  ClientActivityReportInput,
  HostPowerSnapshot,
} from "@t3tools/contracts/background";
import type { AuthSessionId, RpcClientId } from "@t3tools/contracts/baseSchemas";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
  type ResolvedBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { forkParked, ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostPowerMonitor from "./HostPowerMonitor.ts";

export class BackgroundPolicy extends Context.Service<
  BackgroundPolicy,
  {
    readonly reportClientActivity: (
      session: { readonly sessionId: AuthSessionId; readonly owner: boolean },
      rpcClientId: RpcClientId,
      input: ClientActivityReportInput,
    ) => Effect.Effect<void>;
    readonly removeRpcClient: (
      sessionId: AuthSessionId,
      rpcClientId: RpcClientId,
    ) => Effect.Effect<void>;
    readonly snapshot: Effect.Effect<BackgroundPolicySnapshot>;
    readonly shouldRunScopeWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    readonly shouldRunOpportunisticWork: Effect.Effect<boolean>;
    /** Host power and lock state only, for server-owned work that no client lease asks for. */
    readonly shouldRunHostWork: Effect.Effect<boolean>;
    /** The owner uses web or desktop now, or stopped too recently to call them away. */
    readonly ownerPresent: Effect.Effect<boolean>;
    /** Ticks each time `ownerPresent` may have turned false. Ask it again: a tick can be moot. */
    readonly streamOwnerLeft: Stream.Stream<void>;
    /** Epoch milliseconds of the owner's last known input on web or desktop, 0 when unknown. */
    readonly ownerLastInputAt: Effect.Effect<number>;
  }
>()("t3/background/BackgroundPolicy") {}

const DEFAULT_LEASE_TTL_MS = 45_000;
const MAX_LEASE_TTL_MS = 120_000;
const MAX_CLIENT_ACTIVITY_LEASES_PER_RPC_CLIENT = 16;
// A window switch or a reconnect is not an absence.
const OWNER_ABSENCE_GRACE_MS = 10_000;
// Clients reconnect with backoff after a server start, so the first absence takes longer to tell.
const OWNER_RECONNECT_GRACE_MS = 30_000;
const MAX_OWNER_PRESENT_MS = MAX_LEASE_TTL_MS + OWNER_ABSENCE_GRACE_MS;

function scopeKey(scope: BackgroundScope): string {
  switch (scope.type) {
    case "server-config":
    case "diagnostics":
      return scope.type;
    case "provider-status":
      return scope.instanceId ? `${scope.type}:${scope.instanceId}` : scope.type;
    case "vcs-status":
    case "git-refs":
      return `${scope.type}:${scope.cwd}`;
    case "thread":
      return `${scope.type}:${scope.threadId}`;
  }
}

function isLeaseActive(lease: ClientActivityLease, now: DateTime.Utc): boolean {
  return DateTime.isGreaterThan(lease.expiresAt, now);
}

function leaseKey(lease: Pick<ClientActivityLease, "sessionId" | "rpcClientId" | "clientId">) {
  return JSON.stringify([lease.sessionId, lease.rpcClientId, lease.clientId]);
}

function upsertClientActivityLease(
  leases: ReadonlyMap<string, ClientActivityLease>,
  lease: ClientActivityLease,
  now: DateTime.Utc,
): Map<string, ClientActivityLease> {
  const next = new Map(leases);
  for (const [key, current] of next) {
    if (!isLeaseActive(current, now)) {
      next.delete(key);
    }
  }

  const key = leaseKey(lease);
  if (!next.has(key)) {
    let connectionLeaseCount = 0;
    let oldestConnectionLease:
      | {
          readonly key: string;
          readonly updatedAtMs: number;
        }
      | undefined;
    for (const [currentKey, current] of next) {
      if (current.sessionId !== lease.sessionId || current.rpcClientId !== lease.rpcClientId) {
        continue;
      }
      connectionLeaseCount += 1;
      const updatedAtMs = DateTime.toEpochMillis(current.updatedAt);
      if (oldestConnectionLease === undefined || updatedAtMs < oldestConnectionLease.updatedAtMs) {
        oldestConnectionLease = { key: currentKey, updatedAtMs };
      }
    }
    if (
      connectionLeaseCount >= MAX_CLIENT_ACTIVITY_LEASES_PER_RPC_CLIENT &&
      oldestConnectionLease !== undefined
    ) {
      next.delete(oldestConnectionLease.key);
    }
  }

  next.set(key, lease);
  return next;
}

function isForegroundLease(lease: ClientActivityLease, now: DateTime.Utc): boolean {
  return isLeaseActive(lease, now) && lease.visible && (lease.focused || lease.recentlyInteracted);
}

// A session paired with a link or QR code names no person, so only the owner's own sessions count.
function isOwnerComputer(lease: ClientActivityLease): boolean {
  return (
    lease.ownerSession && (lease.clientKind === "web" || lease.clientKind === "desktop-renderer")
  );
}

function isOwnerAttending(lease: ClientActivityLease, now: DateTime.Utc): boolean {
  return (
    isLeaseActive(lease, now) &&
    isOwnerComputer(lease) &&
    (lease.anyWindowFocused ?? (lease.visible && lease.focused)) &&
    lease.recentlyInteracted &&
    lease.lockedOrSuspended !== true
  );
}

// A deadline too far ahead is from before the host's clock was set back, so it has passed.
const isPresentUntil = (untilMs: number, nowMs: number) =>
  nowMs < untilMs && untilMs - nowMs <= MAX_OWNER_PRESENT_MS;

// A timer can fire a millisecond before the clock gets there, so this reads the clock again.
const sleepWhilePresent = (untilMs: number): Effect.Effect<void> =>
  Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
    isPresentUntil(untilMs, nowMs)
      ? Effect.andThen(Effect.sleep(untilMs - nowMs), sleepWhilePresent(untilMs))
      : Effect.void,
  );

interface LeaseState {
  readonly leases: ReadonlyMap<string, ClientActivityLease>;
  /** Epoch milliseconds the owner counts as present until, unless a report moves it. */
  readonly ownerPresentUntil: number;
  /** Outlives the lease that told it. */
  readonly ownerLastInputAt: number;
}

function withLeases(
  state: LeaseState,
  leases: LeaseState["leases"],
  now: DateTime.Utc,
): LeaseState {
  const ownerLastInputAt = Math.max(
    state.ownerLastInputAt,
    ...[...leases.values()].flatMap((lease) =>
      isOwnerComputer(lease) && lease.lastInputAt !== undefined
        ? [DateTime.toEpochMillis(lease.lastInputAt)]
        : [],
    ),
  );
  const attending = [...leases.values()].filter((lease) => isOwnerAttending(lease, now));
  if (attending.length > 0) {
    const attendingUntil = Math.max(
      ...attending.map((lease) => DateTime.toEpochMillis(lease.expiresAt)),
    );
    return {
      leases,
      ownerLastInputAt,
      ownerPresentUntil: attendingUntil + OWNER_ABSENCE_GRACE_MS,
    };
  }
  const justLeft = [...state.leases.values()].some((lease) => isOwnerAttending(lease, now));
  return {
    leases,
    ownerLastInputAt,
    ownerPresentUntil: justLeft
      ? DateTime.toEpochMillis(now) + OWNER_ABSENCE_GRACE_MS
      : state.ownerPresentUntil,
  };
}

function leaseHasScope(lease: ClientActivityLease, scope: BackgroundScope): boolean {
  const key = scopeKey(scope);
  return lease.scopes.some((leaseScope) => scopeKey(leaseScope) === key);
}

function hasThermalPressure(hostPower: HostPowerSnapshot): boolean {
  return hostPower.thermalState === "serious" || hostPower.thermalState === "critical";
}

function isHostConstrained(
  hostPower: HostPowerSnapshot,
  settings: ResolvedBackgroundActivitySettings,
): boolean {
  if (hostPower.stale) return false;
  if (
    hostPower.suspended ||
    (settings.pauseWhenHostLocked && hostPower.locked === "true") ||
    hasThermalPressure(hostPower)
  ) {
    return true;
  }
  if (settings.pauseWhenHostLowPower && hostPower.lowPowerMode === "true") return true;
  return settings.pauseWhenOnBattery && hostPower.onBattery === "true";
}

function isClientConstrained(
  lease: ClientActivityLease,
  settings: ResolvedBackgroundActivitySettings,
): boolean {
  return settings.pauseWhenClientLowPower && lease.lowPowerMode === "true";
}

function leaseMayRunScopedWork(
  lease: ClientActivityLease,
  scope: BackgroundScope,
  now: DateTime.Utc,
  settings: ResolvedBackgroundActivitySettings,
): boolean {
  const activeWithScope = isLeaseActive(lease, now) && leaseHasScope(lease, scope);
  if (!activeWithScope || isClientConstrained(lease, settings)) {
    return false;
  }
  if (settings.profile === "performance") {
    return true;
  }
  return isForegroundLease(lease, now);
}

function computeSnapshot(input: {
  readonly hostPower: HostPowerSnapshot;
  readonly leases: ReadonlyMap<string, ClientActivityLease>;
  readonly now: DateTime.Utc;
  readonly settings: ResolvedBackgroundActivitySettings;
  readonly updatedAt: DateTime.Utc;
}): BackgroundPolicySnapshot {
  const activeLeases = [...input.leases.values()].filter((lease) =>
    isLeaseActive(lease, input.now),
  );
  const foregroundLeases = activeLeases.filter((lease) => isForegroundLease(lease, input.now));
  const activeScopeKeys = new Set<string>();
  for (const lease of activeLeases) {
    for (const scope of lease.scopes) {
      activeScopeKeys.add(scopeKey(scope));
    }
  }

  return {
    hostPower: input.hostPower,
    leases: activeLeases,
    activeForegroundLeaseCount: foregroundLeases.length,
    activeScopeKeys: [...activeScopeKeys].toSorted(),
    shouldRunOpportunisticWork:
      foregroundLeases.some((lease) => !isClientConstrained(lease, input.settings)) &&
      !isHostConstrained(input.hostPower, input.settings),
    updatedAt: input.updatedAt,
  };
}

/** @public */
export const make = Effect.fn("background.policy.make")(function* () {
  const hostPowerMonitor = yield* HostPowerMonitor.HostPowerMonitor;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const startedAt = yield* Clock.currentTimeMillis;
  const stateRef = yield* SubscriptionRef.make<LeaseState>({
    leases: new Map(),
    ownerPresentUntil: startedAt + OWNER_RECONNECT_GRACE_MS,
    ownerLastInputAt: 0,
  });
  // A standby can wait long before it takes over, and clients reconnect only then.
  if ((yield* ServerActivation) !== undefined) {
    yield* forkParked(
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        SubscriptionRef.update(stateRef, (state) => ({
          ...state,
          ownerPresentUntil: Math.max(state.ownerPresentUntil, now + OWNER_RECONNECT_GRACE_MS),
        })),
      ),
    );
  }
  const updateLeases = Effect.fnUntraced(function* (
    update: (leases: LeaseState["leases"], now: DateTime.Utc) => LeaseState["leases"],
  ) {
    const now = yield* DateTime.now;
    yield* SubscriptionRef.update(stateRef, (state) =>
      withLeases(state, update(state.leases, now), now),
    );
  });

  const backgroundActivitySettings = serverSettings.getSettings.pipe(
    Effect.map(resolveServerBackgroundActivitySettings),
    Effect.orElseSucceed(() => getBackgroundActivityPresetSettings("balanced")),
  );

  const snapshot = Effect.gen(function* () {
    const [hostPower, { leases }, now, settings] = yield* Effect.all([
      hostPowerMonitor.snapshot,
      SubscriptionRef.get(stateRef),
      DateTime.now,
      backgroundActivitySettings,
    ]);
    return computeSnapshot({ hostPower, leases, now, settings, updatedAt: now });
  });

  const reportClientActivity: BackgroundPolicy["Service"]["reportClientActivity"] = Effect.fn(
    "BackgroundPolicy.reportClientActivity",
  )(function* (session, rpcClientId, input) {
    const ttlMs = Math.min(Math.max(input.ttlMs ?? DEFAULT_LEASE_TTL_MS, 1_000), MAX_LEASE_TTL_MS);
    yield* updateLeases((leases, now) => {
      const lease: ClientActivityLease = {
        sessionId: session.sessionId,
        rpcClientId,
        clientId: input.clientId,
        clientKind: input.clientKind,
        visible: input.visible,
        focused: input.focused,
        recentlyInteracted: input.recentlyInteracted,
        ...(input.anyWindowFocused !== undefined
          ? { anyWindowFocused: input.anyWindowFocused }
          : {}),
        ...(input.lockedOrSuspended !== undefined
          ? { lockedOrSuspended: input.lockedOrSuspended }
          : {}),
        ...(input.lastInputAgeMs !== undefined
          ? { lastInputAt: DateTime.subtract(now, { milliseconds: input.lastInputAgeMs }) }
          : {}),
        ownerSession: session.owner,
        ...(input.appState !== undefined ? { appState: input.appState } : {}),
        ...(input.lowPowerMode !== undefined ? { lowPowerMode: input.lowPowerMode } : {}),
        scopes: input.scopes,
        updatedAt: now,
        expiresAt: DateTime.add(now, { milliseconds: ttlMs }),
      };
      return upsertClientActivityLease(leases, lease, now);
    });
  });

  const removeRpcClient: BackgroundPolicy["Service"]["removeRpcClient"] = (
    sessionId,
    rpcClientId,
  ) =>
    updateLeases((leases) => {
      const next = new Map(leases);
      for (const [key, lease] of next) {
        if (lease.sessionId === sessionId && lease.rpcClientId === rpcClientId) {
          next.delete(key);
        }
      }
      return next;
    });

  const shouldRunScopeWork: BackgroundPolicy["Service"]["shouldRunScopeWork"] = Effect.fn(
    "BackgroundPolicy.shouldRunScopeWork",
  )(function* (scope) {
    const [current, settings] = yield* Effect.all([snapshot, backgroundActivitySettings]);
    if (isHostConstrained(current.hostPower, settings)) {
      return false;
    }
    return current.leases.some((lease) =>
      leaseMayRunScopedWork(lease, scope, current.updatedAt, settings),
    );
  });

  const shouldRunHostWork = Effect.all([
    hostPowerMonitor.snapshot,
    backgroundActivitySettings,
  ]).pipe(Effect.map(([hostPower, settings]) => !isHostConstrained(hostPower, settings)));

  const shouldRunOpportunisticWork = Effect.map(
    snapshot,
    (current) => current.shouldRunOpportunisticWork,
  );

  const ownerPresent = Effect.zipWith(
    SubscriptionRef.get(stateRef),
    Clock.currentTimeMillis,
    (state, now) => isPresentUntil(state.ownerPresentUntil, now),
  );

  const streamOwnerLeft = SubscriptionRef.changes(stateRef).pipe(
    Stream.map((state) => state.ownerPresentUntil),
    Stream.changes,
    Stream.switchMap((untilMs) => Stream.fromEffect(sleepWhilePresent(untilMs))),
  );

  const ownerLastInputAt = Effect.map(
    SubscriptionRef.get(stateRef),
    (state) => state.ownerLastInputAt,
  );

  yield* Effect.forever(
    Effect.sleep("15 seconds").pipe(
      Effect.andThen(
        updateLeases((leases, now) => {
          const next = new Map(leases);
          for (const [key, lease] of next) {
            if (!isLeaseActive(lease, now)) {
              next.delete(key);
            }
          }
          return next;
        }),
      ),
    ),
  ).pipe(Effect.forkScoped);

  return BackgroundPolicy.of({
    reportClientActivity,
    removeRpcClient,
    snapshot,
    shouldRunScopeWork,
    shouldRunOpportunisticWork,
    shouldRunHostWork,
    ownerPresent,
    streamOwnerLeft,
    ownerLastInputAt,
  });
});

export const layer = Layer.effect(BackgroundPolicy, make());
