import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeEvents from "node:events";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as DesktopUserPresence from "./DesktopUserPresence.ts";

const makePresence = Effect.gen(function* () {
  const system = new NodeEvents.EventEmitter();
  const userPresence = yield* DesktopUserPresence.make.pipe(
    Effect.provideService(ElectronApp.ElectronApp, {
      ...(yield* ElectronApp.ElectronApp),
      on: (name, listener) =>
        Effect.sync(() => void system.on(name, (...args) => listener(...(args as never)))),
    }),
    Effect.provideService(ElectronPowerMonitor.ElectronPowerMonitor, {
      ...(yield* ElectronPowerMonitor.ElectronPowerMonitor),
      onSimpleEvent: (name, listener) => Effect.sync(() => void system.on(name, listener)),
    }),
    Effect.provideService(ElectronWindow.ElectronWindow, {
      ...(yield* ElectronWindow.ElectronWindow),
      sendAll: () => Effect.void,
    }),
  );
  return {
    current: userPresence.current,
    emit: (name: string, window?: object) => system.emit(name, {}, window),
  };
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      ElectronApp.layer,
      ElectronPowerMonitor.layer,
      ElectronWindow.layer,
      DesktopBrowserHost.layer,
    ),
  ),
);

it.effect("follows focus between windows whose events arrive out of order", () =>
  Effect.gen(function* () {
    const { current, emit } = yield* makePresence;
    const main = { isDestroyed: () => false };
    const popout = { isDestroyed: () => false };
    emit("browser-window-focus", main);
    emit("browser-window-focus", popout);
    emit("browser-window-blur", main);
    expect((yield* current).anyWindowFocused, "the pop-out has the focus").toBe(true);
    emit("browser-window-blur", popout);
    expect((yield* current).anyWindowFocused).toBe(false);
  }),
);

it.effect("counts a computer that wakes up locked as locked", () =>
  Effect.gen(function* () {
    const { current, emit } = yield* makePresence;
    emit("lock-screen");
    emit("suspend");
    emit("resume");
    expect((yield* current).lockedOrSuspended).toBe(true);
    emit("unlock-screen");
    expect((yield* current).lockedOrSuspended).toBe(false);
  }),
);
