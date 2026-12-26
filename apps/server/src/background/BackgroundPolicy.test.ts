import { assert, describe, it } from "@effect/vitest";
import type { HostPowerSnapshot, ClientActivityReportInput } from "@t3tools/contracts/background";
import { AuthSessionId, RpcClientId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundPolicy from "./BackgroundPolicy.ts";
import * as HostPowerMonitor from "./HostPowerMonitor.ts";

const TEST_NOW = DateTime.makeUnsafe("2026-05-13T00:00:00.000Z");

const nominalHostPower: HostPowerSnapshot = {
  source: "unknown",
  idle: "unknown",
  idleSeconds: null,
  locked: "unknown",
  suspended: false,
  onBattery: "unknown",
  lowPowerMode: "unknown",
  thermalState: "unknown",
  stale: true,
  updatedAt: TEST_NOW,
};

function makeReport(overrides: Partial<ClientActivityReportInput> = {}): ClientActivityReportInput {
  return {
    clientId: "client-1",
    clientKind: "web",
    visible: true,
    focused: true,
    recentlyInteracted: true,
    scopes: [{ type: "vcs-status", cwd: "/repo" }],
    ttlMs: 45_000,
    observedAt: TEST_NOW,
    ...overrides,
  };
}

function layerFor(
  hostPower: HostPowerSnapshot,
  settingsOverrides: Parameters<typeof ServerSettings.layerTest>[0] = {},
) {
  const layerHost = Layer.effect(
    HostPowerMonitor.HostPowerMonitor,
    Effect.gen(function* () {
      const changes = yield* PubSub.sliding<HostPowerSnapshot>(1);
      let snapshot = hostPower;
      return HostPowerMonitor.HostPowerMonitor.of({
        snapshot: Effect.sync(() => snapshot),
        report: (next) =>
          Effect.sync(() => {
            snapshot = next;
          }).pipe(Effect.andThen(PubSub.publish(changes, next)), Effect.asVoid),
        streamChanges: Stream.fromPubSub(changes),
      });
    }),
  );
  return BackgroundPolicy.layer.pipe(
    Layer.provide(Layer.merge(layerHost, ServerSettings.layerTest(settingsOverrides))),
  );
}

describe("BackgroundPolicy", () => {
  it.effect("removes all leases for a disconnected websocket connection", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy.reportClientActivity(
        { sessionId: AuthSessionId.make("session-1"), owner: false },
        RpcClientId.make(1),
        makeReport(),
      );
      yield* policy.removeRpcClient(AuthSessionId.make("session-1"), RpcClientId.make(1));

      const snapshot = yield* policy.snapshot;
      assert.equal(snapshot.activeForegroundLeaseCount, 0);
      assert.deepStrictEqual(snapshot.activeScopeKeys, []);
      assert.equal(snapshot.shouldRunOpportunisticWork, false);
    }).pipe(Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect("keeps leases from another session when rpc client ids are reused", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      const rpcClientId = RpcClientId.make(1);
      yield* policy.reportClientActivity(
        { sessionId: AuthSessionId.make("session-1"), owner: false },
        rpcClientId,
        makeReport({ clientId: "client-1" }),
      );
      yield* policy.reportClientActivity(
        { sessionId: AuthSessionId.make("session-2"), owner: false },
        rpcClientId,
        makeReport({ clientId: "client-2" }),
      );

      yield* policy.removeRpcClient(AuthSessionId.make("session-1"), rpcClientId);

      const snapshot = yield* policy.snapshot;
      assert.equal(snapshot.activeForegroundLeaseCount, 1);
      assert.equal(snapshot.leases[0]?.sessionId, AuthSessionId.make("session-2"));
      assert.equal(snapshot.leases[0]?.clientId, "client-2");
    }).pipe(Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect("host work follows host constraints without any client lease", () =>
    Effect.gen(function* () {
      const nominal = yield* BackgroundPolicy.BackgroundPolicy.pipe(
        Effect.provide(layerFor({ ...nominalHostPower, stale: false })),
      );
      assert.equal(yield* nominal.shouldRunHostWork, true);
      const locked = yield* BackgroundPolicy.BackgroundPolicy.pipe(
        Effect.provide(layerFor({ ...nominalHostPower, locked: "true", stale: false })),
      );
      assert.equal(yield* locked.shouldRunHostWork, false);
    }),
  );

  it.effect("keeps background demand visible while preventing scoped work", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy.reportClientActivity(
        { sessionId: AuthSessionId.make("session-1"), owner: false },
        RpcClientId.make(1),
        makeReport({ focused: false, visible: false }),
      );

      const snapshot = yield* policy.snapshot;
      assert.equal(snapshot.activeForegroundLeaseCount, 0);
      assert.deepStrictEqual(snapshot.activeScopeKeys, ["vcs-status:/repo"]);
      assert.equal(yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo" }), false);
    }).pipe(Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect(
    "performance profile keeps scoped work active for renewed hidden leases until expiry",
    () =>
      Effect.gen(function* () {
        const policy = yield* BackgroundPolicy.BackgroundPolicy;
        const scope = { type: "vcs-status", cwd: "/repo" } as const;
        const hiddenReport = makeReport({
          visible: false,
          focused: false,
          recentlyInteracted: false,
          appState: "background",
          ttlMs: 120_000,
        });

        yield* policy.reportClientActivity(
          { sessionId: AuthSessionId.make("session-1"), owner: false },
          RpcClientId.make(1),
          hiddenReport,
        );
        assert.equal(yield* policy.shouldRunScopeWork(scope), true);

        yield* TestClock.adjust("75 seconds");
        assert.equal(yield* policy.shouldRunScopeWork(scope), true);

        yield* policy.reportClientActivity(
          { sessionId: AuthSessionId.make("session-1"), owner: false },
          RpcClientId.make(1),
          hiddenReport,
        );
        yield* TestClock.adjust("75 seconds");
        assert.equal(yield* policy.shouldRunScopeWork(scope), true);

        yield* TestClock.adjust("50 seconds");
        assert.equal(yield* policy.shouldRunScopeWork(scope), false);
      }).pipe(
        Effect.provide(layerFor(nominalHostPower, { backgroundActivityProfile: "performance" })),
      ),
  );

  it.effect("keeps scoped work active after a recently used visible window loses focus", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy.reportClientActivity(
        { sessionId: AuthSessionId.make("session-1"), owner: false },
        RpcClientId.make(1),
        makeReport({ focused: false, recentlyInteracted: true }),
      );

      const snapshot = yield* policy.snapshot;
      assert.equal(snapshot.activeForegroundLeaseCount, 1);
      assert.equal(snapshot.shouldRunOpportunisticWork, true);
      assert.equal(yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo" }), true);
    }).pipe(Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect("battery saver profile pauses scoped work on battery", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy.reportClientActivity(
        { sessionId: AuthSessionId.make("session-1"), owner: false },
        RpcClientId.make(1),
        makeReport(),
      );

      assert.equal(yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo" }), false);
    }).pipe(
      Effect.provide(
        layerFor(
          {
            ...nominalHostPower,
            onBattery: "true",
            stale: false,
          },
          { backgroundActivityProfile: "battery-saver" },
        ),
      ),
    ),
  );

  const owner = { sessionId: AuthSessionId.make("session-1"), owner: true };
  const rpcClientId = RpcClientId.make(1);

  it.effect.each<{
    readonly name: string;
    readonly present: boolean;
    /** Input here says nothing about the owner reading at their computer. */
    readonly notOwnersInput?: true;
    readonly owner?: false;
    readonly report?: Partial<ClientActivityReportInput>;
  }>([
    { name: "a focused browser tab", present: true },
    { name: "the focused desktop app", report: { clientKind: "desktop-renderer" }, present: true },
    {
      name: "another focused window while the reporting one is hidden",
      report: { visible: false, focused: false, anyWindowFocused: true },
      present: true,
    },
    {
      name: "the mobile app",
      report: { clientKind: "mobile" },
      present: false,
      notOwnersInput: true,
    },
    { name: "a session paired with a link", owner: false, present: false, notOwnersInput: true },
    { name: "an unfocused window", report: { focused: false }, present: false },
    { name: "a hidden window", report: { visible: false }, present: false },
    { name: "no focused window", report: { anyWindowFocused: false }, present: false },
    { name: "no recent input", report: { recentlyInteracted: false }, present: false },
    { name: "a locked computer", report: { lockedOrSuspended: true }, present: false },
  ])(
    "owner presence for $name is $present",
    ({ report, owner: isOwner = true, present, notOwnersInput }) =>
      Effect.gen(function* () {
        const policy = yield* BackgroundPolicy.BackgroundPolicy;
        yield* TestClock.adjust("30 seconds");
        yield* policy.reportClientActivity(
          { ...owner, owner: isOwner },
          rpcClientId,
          makeReport({ lastInputAgeMs: 5_000, ...report }),
        );
        assert.equal(yield* policy.ownerPresent, present);
        assert.equal(yield* policy.ownerLastInputAt, notOwnersInput ? 0 : 25_000);
      }).pipe(Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect("the owner turns absent 10 seconds after leaving, however they leave", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      const changes = yield* Queue.unbounded<boolean>();
      yield* policy.streamOwnerPresent.pipe(
        Stream.runForEach((present) => Queue.offer(changes, present)),
        Effect.forkScoped,
      );
      const report = (overrides: Partial<ClientActivityReportInput> = {}) =>
        policy.reportClientActivity(owner, rpcClientId, makeReport(overrides));
      const expectAbsentIn = Effect.fnUntraced(function* (seconds: number) {
        assert.equal(yield* Queue.take(changes), true);
        yield* TestClock.adjust((seconds - 1) * 1_000);
        assert.equal(yield* policy.ownerPresent, true);
        yield* TestClock.adjust(1_000);
        assert.equal(yield* Queue.take(changes), false);
        assert.equal(yield* policy.ownerPresent, false);
      });

      // After a start, clients get time to reconnect. Only someone at the computer ends that wait.
      yield* report({ focused: false });
      yield* expectAbsentIn(30);

      // The 45 second lease runs out with no further report.
      yield* report();
      yield* expectAbsentIn(55);

      // A 3 second disconnect changes nothing.
      yield* report();
      yield* policy.removeRpcClient(owner.sessionId, rpcClientId);
      yield* TestClock.adjust("3 seconds");
      yield* report();
      yield* TestClock.adjust("20 seconds");
      yield* report({ focused: false });
      yield* expectAbsentIn(10);
    }).pipe(Effect.scoped, Effect.provide(layerFor(nominalHostPower))),
  );

  // Node timers can fire a millisecond before the wall clock gets there.
  it.effect("the owner's absence is announced when a timer fires early", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      const clock = yield* Clock.Clock;
      const announced: Array<readonly [present: boolean, ownerPresent: boolean]> = [];
      yield* policy.streamOwnerPresent.pipe(
        Stream.runForEach((present) =>
          Effect.map(policy.ownerPresent, (now) => announced.push([present, now])),
        ),
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (duration) =>
            clock.sleep(Duration.millis(Math.max(1, Duration.toMillis(duration) - 1))),
        }),
        Effect.forkScoped,
      );
      yield* TestClock.adjust("31 seconds");
      assert.deepStrictEqual(announced, [
        [true, true],
        [false, false],
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerFor(nominalHostPower))),
  );
});
