import type { DesktopUserPresence as DesktopUserPresenceState } from "@t3tools/contracts/ipc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { USER_INPUT_CHANNEL, USER_PRESENCE_CHANNEL } from "../ipc/channels.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";

const INPUT_MESSAGE_INTERVAL_NANOS = 1_000_000_000n;

// Without mouseEnter and mouseLeave: a page that opens under a resting pointer gets those too.
const USER_INPUT = new Set([
  "mouseDown",
  "mouseMove",
  "mouseWheel",
  "keyDown",
  "rawKeyDown",
  "touchStart",
]);

/** Tells the main page what it cannot see itself about the person at this computer. */
export class DesktopUserPresence extends Context.Service<
  DesktopUserPresence,
  {
    readonly current: Effect.Effect<DesktopUserPresenceState>;
    /** An Electron input event a person caused in a window other than the main one. */
    readonly recordInput: (type: string) => void;
  }
>()("@t3tools/desktop/window/DesktopUserPresence") {}

/** @public */
export const make = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const browserHost = yield* DesktopBrowserHost.DesktopBrowserHost;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  let state: {
    readonly focusedWindow: Electron.BrowserWindow | null;
    readonly locked: boolean;
    readonly suspended: boolean;
  } = { focusedWindow: null, locked: false, suspended: false };
  const read = (): DesktopUserPresenceState => ({
    anyWindowFocused: state.focusedWindow !== null && !state.focusedWindow.isDestroyed(),
    lockedOrSuspended: state.locked || state.suspended,
  });
  const update = (change: Partial<typeof state>) => {
    state = { ...state, ...change };
    runFork(electronWindow.sendAll(USER_PRESENCE_CHANNEL, read()));
  };

  let nextInputAtNanos = 0n;
  const recordInput = (type: string) => {
    // Monotonic: a wall clock set back would hold back input until it catches up.
    const nowNanos = clock.monotonicTimeNanosUnsafe();
    if (!USER_INPUT.has(type) || nowNanos < nextInputAtNanos) return;
    nextInputAtNanos = nowNanos + INPUT_MESSAGE_INTERVAL_NANOS;
    runFork(electronWindow.sendAll(USER_INPUT_CHANNEL));
  };

  yield* electronApp.on(
    "browser-window-focus",
    (_event: Electron.Event, focusedWindow: Electron.BrowserWindow) => update({ focusedWindow }),
  );
  yield* electronApp.on(
    "browser-window-blur",
    (_event: Electron.Event, window: Electron.BrowserWindow) => {
      // The next window can report its focus before this one reports its blur.
      if (state.focusedWindow === window) update({ focusedWindow: null });
    },
  );
  yield* powerMonitor.onSimpleEvent("lock-screen", () => update({ locked: true }));
  yield* powerMonitor.onSimpleEvent("unlock-screen", () => update({ locked: false }));
  yield* powerMonitor.onSimpleEvent("suspend", () => update({ suspended: true }));
  yield* powerMonitor.onSimpleEvent("resume", () => update({ suspended: false }));
  yield* browserHost.localInput.pipe(
    Stream.runForEach((type) => Effect.sync(() => recordInput(type))),
    Effect.forkScoped({ startImmediately: true }),
  );

  return DesktopUserPresence.of({ current: Effect.sync(read), recordInput });
});

export const layer = Layer.effect(DesktopUserPresence, make);
