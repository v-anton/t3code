import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as McpSchema from "effect/ai/McpSchema";
import type * as Tool from "effect/ai/Tool";
import type * as Toolkit from "effect/ai/Toolkit";

import type { CapabilityToolkit } from "@t3tools/contracts/capabilityProfile";
import {
  decideCapability,
  pathLimit,
  type ClassifiedTool,
  type ToolEffect,
} from "@t3tools/shared/capabilityProfile";
import {
  CapabilityLimit,
  ELSEWHERE,
  type ProfiledCaller,
} from "../orchestration-v2/CapabilityLimit.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ToolFailures from "./ToolFailures.ts";
import {
  assertFullAccessNamingLink,
  assertNotLinked,
  assertSameLink,
  callerLinkOrigin,
} from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import {
  assertBroadestAccess,
  assertFullAccess,
  assertLiveCaller,
  assertTargetUnderProfile,
  assertTargetWithinLimits,
  type Caller,
  loadCaller,
  readCaller,
  unavailable,
} from "./threadAccess.ts";

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("t3/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

interface Effects<in P> {
  readonly possible: ReadonlyArray<ToolEffect>;
  readonly of: (params: P, callerThreadId: ThreadId | undefined) => ToolEffect;
  readonly handsOverFiles?: ((params: P) => boolean) | undefined;
  /** Whether the arguments name another folder for the work they start. */
  readonly startsElsewhere?:
    | ((params: P, workspace: NonNullable<ProfiledCaller["workspace"]>) => boolean)
    | undefined;
}

const always = (effect: ToolEffect): Effects<unknown> => ({
  possible: [effect],
  of: () => effect,
});

export interface CallFacts {
  readonly path?: string | undefined;
  readonly approval?: string | undefined;
  /** Set when a linked environment decides the rest. */
  readonly elsewhere?: true;
}

interface Inspected<in P = never> {
  readonly effects: Effects<P>;
  readonly check: RemoteCheck<P>;
  readonly facts?: ((params: P) => Effect.Effect<CallFacts, FactsFailure>) | undefined;
}
interface FactsFailure {
  readonly message: string;
}

let declare: <
  P,
  A,
  E,
  R,
  C,
  EC extends OrchestratorMcpFailure,
  RC extends Effect.Services<typeof writingCaller>,
>(declaration: {
  readonly effects: Effects<P>;
  readonly check: (params: P) => Effect.Effect<C, EC, RC>;
  readonly handle: (params: P, checked: C) => Effect.Effect<A, E, R>;
  readonly remote: RemoteCheck<P> | undefined;
}) => Declaration<(params: P) => Effect.Effect<A, E | EC, R | RC>>;
let inspectedOf: <Handler>(declaration: Declaration<Handler>) => Inspected;

/**
 * What a call bound for a linked environment checks here before it goes: the
 * caller, not the thread or project it names, which live there and are
 * checked there. `undefined` for tools that act as the calling thread itself.
 */
type RemoteCheck<P> = (
  params: P,
) => Effect.Effect<unknown, OrchestratorMcpFailure, Effect.Services<typeof writingCaller>>;
let remoteCheckOf: <Handler>(declaration: Declaration<Handler>) => RemoteCheck<never> | undefined;

/** What a call answered in a linked environment does here before it returns. */
type Forwarded<P, A, E, R> = (
  params: P,
  environmentId: EnvironmentId,
  result: A,
) => Effect.Effect<A, E, R>;
let merged: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  remote: RemoteCheck<P> | undefined,
  forwarded: Forwarded<P, A, E, R> | undefined,
  inspected: Inspected,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;
let forwardedOf: <Handler>(
  declaration: Declaration<Handler>,
) => Forwarded<never, unknown, unknown, unknown> | undefined;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools> | DeclaredTools, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** t3code/no-raw-mcp-registration confines Effect's unchecked registration API to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  readonly #remote: RemoteCheck<never> | undefined;
  readonly #forwarded: Forwarded<never, unknown, unknown, unknown> | undefined;
  readonly #inspected: Inspected;
  private constructor(
    token: typeof builtHere,
    handle: Handler,
    remote: RemoteCheck<never> | undefined,
    forwarded: Forwarded<never, unknown, unknown, unknown> | undefined,
    inspected: Inspected,
  ) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
    this.#remote = remote;
    this.#forwarded = forwarded;
    this.#inspected = inspected;
  }
  static {
    declare = ({ effects, check, handle, remote }) =>
      new Declaration(
        builtHere,
        (params) => Effect.flatMap(check(params), (checked) => handle(params, checked)),
        remote,
        undefined,
        { effects, check },
      );
    merged = (handle, remote, forwarded, inspected) =>
      new Declaration(
        builtHere,
        handle,
        remote,
        forwarded as Forwarded<never, unknown, unknown, unknown> | undefined,
        inspected,
      );
    inspectedOf = (declaration) => declaration.#inspected;
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
    remoteCheckOf = (declaration) => declaration.#remote;
    forwardedOf = (declaration) => declaration.#forwarded;
  }
}

const refuseReadOnlyClient = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.client?.access === "read-only"
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "This tool changes the environment, and this MCP client was approved for read-only access.",
          }),
        )
      : Effect.void,
  ),
);

/**
 * An agent can start a turn on its own and call a tool before the run that shows the turn is
 * active, so wait for that run. It needs the thread's lock to start: never wait under one.
 */
const liveCaller = Effect.fn("McpToolAccess.liveCaller")(function* <E, R>(
  load: Effect.Effect<Caller, E, R>,
) {
  const wakes = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const loadActive = Effect.gen(function* () {
    while (true) {
      // Taken before the read, so a run that starts during it is not missed.
      const nextRun = thread === undefined ? undefined : wakes.settled?.(thread.threadId);
      const current = yield* load;
      if (nextRun === undefined || current.caller?.activeRunId !== null) return current;
      yield* nextRun;
    }
  });
  const current = yield* loadActive.pipe(
    Effect.timeoutOption("60 seconds"),
    Effect.flatMap(Option.match({ onNone: () => load, onSome: Effect.succeed })),
  );
  yield* assertLiveCaller(current);
  return current;
});

const writingCaller = refuseReadOnlyClient.pipe(Effect.andThen(liveCaller(loadCaller())));

const orchestratingCaller = refuseReadOnlyClient.pipe(Effect.andThen(liveCaller(readCaller())));

const requireThreadCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
);

export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare({
    effects: always("read"),
    check: () => Effect.void,
    handle: (params: P) => handle(params),
    remote: () => Effect.void,
  });

// Each of these reads holds one of the server's four SQLite readers for seconds on a large
// database. A burst of agents reading history took every reader, and UI reads waited behind them.
const historyReads = Semaphore.makeUnsafe(2);

/** A read over many threads or a whole timeline. Only two run at once; the rest wait their turn. */
export const readsHistory = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  reads((params: P) => historyReads.withPermits(1)(handle(params)));

export const readsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare({
    effects: always("read"),
    check: () => requireThreadCaller,
    handle: (params: P) => handle(params),
    remote: undefined,
  });

export const actsAsCaller = <P, A, E, R>(
  effect: Exclude<ToolEffect, "environment">,
  handle: (params: P, activeRunId: RunId | null) => Effect.Effect<A, E, R>,
  options?: Pick<Effects<P>, "handsOverFiles">,
) =>
  declare({
    effects: { ...always(effect), ...options },
    check: () => requireThreadCaller.pipe(Effect.andThen(writingCaller)),
    handle: (params: P, { caller }) => handle(params, caller?.activeRunId ?? null),
    remote: undefined,
  });

/**
 * Changes something that belongs to no thread, such as a pending upload or a
 * scheduled task. Work a linked environment started may not: none of it
 * carries the link's origin, so none of it is that link's.
 */
export const writes = <P, A, E, R>(
  effect: Extract<ToolEffect, "own-thread" | "external" | "environment">,
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: {
    /** Whether a linked caller may make it, as for uploads its own sends need. */
    readonly linkedCallers?: "allowed" | { readonly refused: string };
  },
) =>
  declare({
    effects: always(effect),
    check: () =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          options?.linkedCallers === "allowed"
            ? Effect.void
            : assertNotLinked(
                caller,
                options?.linkedCallers?.refused ?? "change this environment's scheduled tasks",
              ),
        ),
      ),
    handle: (params: P) => handle(params),
    remote: () => orchestratingCaller,
  });

/**
 * Drives work that runs for this environment's owner in modes its definition picks, such as a
 * workflow run. `what` names it in a refusal, after "can" or "cannot".
 */
export const writesOwnerWork = <P, A, E, R>(
  what: string,
  handle: (params: P) => Effect.Effect<A, E, R>,
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap((caller) => assertNotLinked(caller, what)),
    Effect.tap((caller) => assertBroadestAccess(caller, what)),
  );
  return declare({
    effects: always("environment"),
    check: () => check,
    handle: (params: P) => handle(params),
    remote: () => check,
  });
};

/** Requires handler capability checks, not thread control; linked work is refused the same way. */
export const writesWithCapability = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare({
    effects: always("external"),
    check: () =>
      writingCaller.pipe(
        Effect.tap((caller) => assertNotLinked(caller, "start work here that is not its link's")),
      ),
    handle: (params: P) => handle(params),
    remote: () => writingCaller,
  });

export const writesThreads = <P, A, E, R>(
  threads: (params: P) => ReadonlyArray<ThreadId | undefined>,
  handle: (params: P) => Effect.Effect<A, E, R>,
  effects: {
    readonly possible: ReadonlyArray<ToolEffect>;
    readonly of: (params: P, callerThreadId: ThreadId | undefined) => ToolEffect;
  } = {
    possible: ["own-thread", "other-threads"],
    of: (params, callerThreadId) =>
      threads(params).every((threadId) => threadId === undefined || threadId === callerThreadId)
        ? "own-thread"
        : "other-threads",
  },
) =>
  declare({
    effects,
    check: Effect.fn("McpToolAccess.checkThreads")(function* (params: P) {
      const caller = yield* writingCaller;
      for (const threadId of threads(params)) {
        if (threadId === undefined || threadId === caller.scope.thread?.threadId) continue;
        const target = yield* caller.threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(unavailable));
        if (target !== null && target.deletedAt === null) {
          yield* assertTargetWithinLimits(caller.limits, target, caller.scope.client);
          yield* assertSameLink(caller, target);
          yield* assertTargetUnderProfile(caller, target);
        }
      }
      return caller;
    }),
    handle: Effect.fnUntraced(function* (params: P, caller: Caller) {
      // Modes can rise after this check; the orchestrator rechecks under lock and records refusal before handlers wrap errors.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      return yield* handle(params).pipe(
        Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail<E | OrchestratorMcpFailure>(
              refusal === undefined ? error : escalationDenied(refusal),
            ),
          ),
        ),
      );
    }),
    remote: () => writingCaller,
  });

const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

export interface StartedModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The linked environment the caller acts for. The thread must carry it. */
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

/**
 * Starts threads with the modes `modes` requests, which may not be broader
 * than the caller's. `linked` says what a linked caller gets: threads stamped
 * with its `linkOrigin`, or a refusal where the tool cannot carry one.
 */
export const startsThreads = <P, A, E, R>(
  modes: (params: P) => {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  handle: (params: P, modes: StartedModes) => Effect.Effect<A, E, R>,
  linked: "stamped" | { readonly refused: string },
  effect: Extract<ToolEffect, "start-work" | "environment"> = "start-work",
  options?: Pick<Effects<P>, "startsElsewhere">,
) => {
  const started = Effect.fn("McpToolAccess.started")(function* (caller: Caller, params: P) {
    const requested = modes(params);
    return {
      runtimeMode: yield* resolveRuntimeMode(caller.limits.runtimeMode, requested.runtimeMode),
      interactionMode: yield* resolveInteractionMode(
        caller.limits.interactionMode,
        requested.interactionMode,
      ),
      linkOrigin: callerLinkOrigin(caller),
    } satisfies StartedModes;
  });
  return declare({
    effects: { ...always(effect), ...options },
    check: Effect.fn("McpToolAccess.checkStarted")(function* (params: P) {
      const caller = yield* writingCaller;
      if (linked !== "stamped") yield* assertNotLinked(caller, linked.refused);
      return yield* started(caller, params);
    }),
    handle,
    remote: (params: P) => Effect.flatMap(writingCaller, (caller) => started(caller, params)),
  });
};

/** One tool with two access rules, picked per call, such as create versus update. */
export const either = <P, A, E, R, A2, E2, R2>(
  useFirst: (params: P) => boolean,
  first: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  second: Declaration<(params: P) => Effect.Effect<A2, E2, R2>>,
) => {
  const remotes = [remoteCheckOf(first), remoteCheckOf(second)] as ReadonlyArray<
    RemoteCheck<P> | undefined
  >;
  const arms = [inspectedOf(first), inspectedOf(second)] as const;
  const armOf = (params: P) =>
    arms[useFirst(params) ? 0 : 1] as Inspected & {
      readonly effects: Effects<P>;
    };
  return merged(
    (params: P): Effect.Effect<A | A2, E | E2, R | R2> =>
      useFirst(params) ? checkedHandler(first)(params) : checkedHandler(second)(params),
    (params) =>
      remotes[useFirst(params) ? 0 : 1]?.(params) ??
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This action acts as the calling thread, which is here. Omit environmentId.",
        }),
      ),
    undefined,
    {
      effects: {
        possible: [...new Set(arms.flatMap((arm) => arm.effects.possible))],
        of: (params: P, callerThreadId) => armOf(params).effects.of(params, callerThreadId),
        handsOverFiles: (params: P) => armOf(params).effects.handsOverFiles?.(params) === true,
        startsElsewhere: (params: P, workspace) =>
          armOf(params).effects.startsElsewhere?.(params, workspace) === true,
      },
      check: (params: P) => armOf(params).check(params as never),
      facts: (params: P) => armOf(params).facts?.(params as never) ?? Effect.succeed<CallFacts>({}),
    },
  );
};

/**
 * `declaration`, whose result from a linked environment then goes through
 * `forwarded` here, for what this environment records about the call.
 */
export const afterForwarding = <P, A, E, R, E2, R2>(
  declaration: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  forwarded: Forwarded<P, A, E2, R2>,
) =>
  merged(
    checkedHandler(declaration) as (params: P) => Effect.Effect<A, E | E2, R | R2>,
    remoteCheckOf(declaration) as RemoteCheck<P> | undefined,
    forwarded,
    inspectedOf(declaration),
  );

export const withFacts = <P, A, E, R, RF>(
  declaration: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  facts: (params: P) => Effect.Effect<CallFacts, FactsFailure, RF>,
) =>
  merged(
    checkedHandler(declaration) as (params: P) => Effect.Effect<A, E, R | RF>,
    remoteCheckOf(declaration) as RemoteCheck<P> | undefined,
    forwardedOf(declaration) as Forwarded<P, A, E, R | RF> | undefined,
    {
      ...inspectedOf(declaration),
      facts: facts as (params: P) => Effect.Effect<CallFacts, FactsFailure>,
    },
  );

/** For a dry run of a tool that saves these settings: a policy's lock refuses a save that changes one. */
export const savesSettings = Effect.fnUntraced(function* (settings: object) {
  const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
  const locked = Object.entries(settings).find(
    ([path, value]) => value != null && isManagedSettingPath(managedPolicy, path),
  );
  return locked === undefined
    ? {}
    : yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `a policy sets ${locked[0]}, so a call that would change it fails.`,
      });
});

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";
const changesEnvironment = "change projects or environment settings";

/** Recheck after waits before writing; caller modes may have changed. */
export const writesEnvironment = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, CheckServices>,
  ) => Effect.Effect<A, E, R>,
  options?: {
    /**
     * Whether a linked caller may make it, as for adding a project: it leaves
     * everything already here as it was.
     */
    readonly linkedCallers?: "allowed";
  },
) => {
  const allow = (caller: Caller) =>
    (options?.linkedCallers === "allowed"
      ? Effect.void
      : assertNotLinked(caller, changesEnvironment)
    ).pipe(
      Effect.andThen(assertFullAccessNamingLink(caller, fullAccessRequired, changesEnvironment)),
    );
  // Handlers check again under a thread lock, where nothing may wait for a wake's run.
  const recheck = readCaller().pipe(Effect.tap(assertLiveCaller), Effect.tap(allow));
  return declare({
    effects: always("environment"),
    check: () => orchestratingCaller.pipe(Effect.tap(allow)),
    handle: (params: P) => handle(params, recheck),
    // Linked work never reaches a link at all; that is checked as the call goes.
    remote: () =>
      orchestratingCaller.pipe(
        Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
      ),
  });
};

type CheckServices = Effect.Services<typeof orchestratingCaller>;

type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

type NotCallable = { readonly call?: never } & { readonly apply?: never };

export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools> | DeclaredTools, EX, RX>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools> | DeclaredTools, EX, RX>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
  }
  static {
    handlersLayer = (layer) => new HandlersLayer(builtHere, layer);
  }
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
}

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers =>
  Struct.map(declarations, checkedHandler);

export type InspectionServices = Effect.Services<typeof writingCaller>;

export interface DeclaredTool extends ClassifiedTool {
  readonly inspect: (params: object) => Effect.Effect<CallFacts, FactsFailure, InspectionServices>;
}

export class DeclaredTools extends Context.Service<
  DeclaredTools,
  ReadonlyMap<string, DeclaredTool>
>()("t3/mcp/McpToolAccess/DeclaredTools") {}

export const ToolDeclaration = Context.Reference<DeclaredTool | undefined>(
  "t3/mcp/McpToolAccess/ToolDeclaration",
  { defaultValue: () => undefined },
);

export class ServedTools extends Context.Service<
  ServedTools,
  { readonly annotationsOf: (tool: string) => Context.Context<never> | undefined }
>()("t3/mcp/McpToolAccess/ServedTools") {}

export const isWithinProfile = (
  scope: McpInvocationContext.McpInvocationScope | undefined,
  annotations: Context.Context<never>,
): boolean => {
  const ceiling = scope?.profiled?.ceiling;
  if (ceiling === undefined || ceiling.length === 0) return true;
  const declared = Context.get(annotations, ToolDeclaration);
  return declared !== undefined && decideCapability(ceiling, declared).allowed;
};

/** Whether any call could pass, so a refused tool says so before it judges the arguments. */
export const assertOffered = Effect.fnUntraced(function* (tool: ClassifiedTool) {
  const { profiled } = yield* McpInvocationContext.McpInvocationContext;
  const decision = decideCapability(profiled?.ceiling ?? [], tool);
  if (!decision.allowed) return yield* ToolFailures.profileRefusal(decision.message);
});

const assertWithinProfile = Effect.fnUntraced(function* (
  tool: ClassifiedTool,
  effects: Effects<never>,
  params: object,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.profiled === undefined) return;
  const { ceiling } = scope.profiled;
  const isElsewhere = namesLinkedEnvironment(scope, params);
  // A thread there is not the caller's own, whatever its id.
  const effect = effects.of(params as never, isElsewhere ? undefined : scope.thread?.threadId);
  const decision = decideCapability(ceiling, { ...tool, effects: [effect] });
  if (!decision.allowed) return yield* ToolFailures.profileRefusal(decision.message);
  if (pathLimit(ceiling) === undefined) return;
  if (effects.handsOverFiles?.(params as never) === true) return yield* filesHandedOver;
  if (effect !== "read" && isElsewhere) return yield* outsideEnvironment;
  const { workspace } = scope.profiled;
  if (workspace !== undefined && effects.startsElsewhere?.(params as never, workspace) === true) {
    return yield* ToolFailures.profileRefusal(ELSEWHERE, "workspace_paths");
  }
});

/** `delegate_task` names its environment inside `target`. */
const namesLinkedEnvironment = (
  scope: McpInvocationContext.McpInvocationScope,
  params: object,
): boolean =>
  [params, Predicate.hasProperty(params, "target") ? params.target : undefined].some(
    (named) =>
      Predicate.hasProperty(named, "environmentId") &&
      PeerForwarding.remoteTarget(scope, named.environmentId as EnvironmentId | undefined) !==
        undefined,
  );

const underProfile = Effect.fnUntraced(function* <A, E, R>(handler: Effect.Effect<A, E, R>) {
  const { profiled } = yield* McpInvocationContext.McpInvocationContext;
  if (profiled === undefined) return yield* handler;
  const refused = yield* Ref.make<string | undefined>(undefined);
  return yield* handler.pipe(
    Effect.provideService(CapabilityLimit, {
      ceiling: profiled.ceiling,
      workspace: profiled.workspace,
      refused,
    }),
    // Handlers replace the errors of their commands, so the orchestrator leaves its reason here.
    Effect.catch((error) =>
      Effect.flatMap(Ref.get(refused), (message) =>
        Effect.fail<E | OrchestratorMcpFailure>(
          message === undefined ? error : ToolFailures.profileRefusal(message),
        ),
      ),
    ),
  );
});

/**
 * A tool runs in a linked environment when its parameters take this target
 * as `environmentId`. Other tools may name an environment for their own
 * reasons, such as the one to link or to move a thread to.
 */
const takesLinkedEnvironment = (tool: Tool.Any) => {
  const parameters: unknown = tool.parametersSchema;
  return (
    Predicate.hasProperty(parameters, "fields") &&
    Predicate.hasProperty(parameters.fields, "environmentId") &&
    parameters.fields.environmentId === OrchestratorMcpEnvironmentTarget
  );
};

const outsideEnvironment = ToolFailures.profileRefusal(
  "This thread's T3 tool profile keeps it to its own workspace, so it cannot start or change work in another environment. Work here, or tell the user what you needed.",
  "workspace_paths",
);

// Another process opens these after T3 Code checked them, so a check could not hold.
const filesHandedOver = ToolFailures.profileRefusal(
  "This thread's T3 tool profile keeps T3 tools to files in its workspace, which T3 Code cannot make sure of for an upload. Tell the user which file to upload, or continue without it.",
  "workspace_paths",
);

const linksUnavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "This environment cannot reach linked environments.",
});

const TOOLKIT_CAPABILITY: Partial<Record<CapabilityToolkit, "preview" | "device">> = {
  browser: "preview",
  devices: "device",
};

const THREAD_ONLY = new Set<unknown>([
  McpInvocationContext.hiddenFromOutsideClients,
  McpInvocationContext.hiddenWithoutBackgroundWait,
]);

/**
 * Every tool that takes a linked environment runs there the same way: its
 * declaration checks the caller here, and the same call goes to the other
 * environment, which checks the rest. The handler here never sees
 * `environmentId`, so it cannot leak into what it writes.
 */
const routed = Effect.fn("McpToolAccess.routed")(function* <Tools extends Record<string, Tool.Any>>(
  toolkitId: CapabilityToolkit,
  toolkit: Toolkit.Toolkit<Tools>,
  declarations: Handlers<Tools>,
  checked: Toolkit.HandlersFrom<Tools>,
) {
  // Optional so toolkits that never leave this environment build without it.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const handlers: Record<string, unknown> = { ...checked };
  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    const tool = toolkit.tools[name];
    if (tool === undefined) continue;
    const remote = remoteCheckOf(declaration);
    if (
      remote === undefined &&
      !THREAD_ONLY.has(Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen))
    )
      return yield* Effect.die(
        `${name} acts as its calling thread, so outside clients must not be offered it.`,
      );
    if (!takesLinkedEnvironment(tool)) continue;
    const forwarded = forwardedOf(declaration) as
      | Forwarded<object, unknown, Tool.Failure<Tools[keyof Tools]>, never>
      | undefined;
    if (remote === undefined)
      return yield* Effect.die(
        `${name} takes a linked environment, but it acts as its calling thread, which is here.`,
      );
    const here = handlers[name] as (
      params: object,
    ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>;
    handlers[name] = ({ environmentId, ...params }: { readonly environmentId?: EnvironmentId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const target = PeerForwarding.remoteTarget(scope, environmentId);
        if (target === undefined) return yield* here(params);
        if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
        yield* (remote as RemoteCheck<typeof params>)(params);
        if (Option.isNone(forwarding)) return yield* linksUnavailable;
        const result = yield* forwarding.value.call(scope, tool, target, {
          ...params,
          environmentId,
        });
        return forwarded === undefined ? result : yield* forwarded(params, target, result);
      });
  }
  // The MCP result of a declared failure is its message, so its code is noted here for analytics.
  for (const [name, handle] of Object.entries(handlers)) {
    const declaration = (declarations as Record<string, Declaration<unknown>>)[name]!;
    const { effects } = inspectedOf(declaration);
    const classified = { name, toolkit: toolkitId, effects: effects.possible };
    handlers[name] = (params: object) =>
      assertWithinProfile(classified, effects, params).pipe(
        Effect.andThen(
          underProfile(
            (
              handle as (
                params: unknown,
              ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>
            )(params),
          ),
        ),
        Effect.tapError(
          Effect.fnUntraced(function* (error) {
            const failure = yield* ToolFailures.ToolCallFailure;
            const code = ToolFailures.declaredFailureCode(error);
            if (failure !== undefined && code !== undefined) failure.code = code;
          }),
        ),
      );
  }
  return handlers as Toolkit.HandlersFrom<Tools>;
});

const declaredTools = <Tools extends Record<string, Tool.Any>>(
  toolkitId: CapabilityToolkit,
  toolkit: Toolkit.Toolkit<Tools>,
  declarations: Handlers<Tools>,
): ReadonlyMap<string, DeclaredTool> =>
  new Map(
    Object.entries<Declaration<unknown>>(declarations).flatMap(([name, declaration]) => {
      const tool = toolkit.tools[name];
      if (tool === undefined) return [];
      const { effects, check, facts } = inspectedOf(declaration);
      const classified = { name, toolkit: toolkitId, effects: effects.possible };
      const inspect = Effect.fn("McpToolAccess.inspect")(function* (params: object) {
        yield* assertWithinProfile(classified, effects, params);
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const { environmentId, ...rest } = params as { readonly environmentId?: EnvironmentId };
        const remote = remoteCheckOf(declaration);
        if (
          takesLinkedEnvironment(tool) &&
          PeerForwarding.remoteTarget(scope, environmentId) !== undefined
        ) {
          if (scope.linkedEnvironments === false)
            return yield* PeerForwarding.linkedEnvironmentsOff;
          yield* PeerForwarding.linkingCaller;
          yield* remote?.(rest as never) ?? Effect.void;
          return { elsewhere: true as const };
        }
        const args = takesLinkedEnvironment(tool) ? rest : params;
        yield* check(args as never);
        const capability = TOOLKIT_CAPABILITY[toolkitId];
        if (capability !== undefined) {
          yield* McpInvocationContext.requireThreadMcpCapability(capability);
        }
        if (toolkitId === "issues") yield* McpInvocationContext.requireMcpCapability("issues");
        return facts === undefined ? {} : yield* facts(args as never);
      });
      return [[name, { ...classified, inspect }] as const];
    }),
  );

export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkitId: CapabilityToolkit,
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> => {
  // Checked as soon as they are given, so a forged declaration fails here.
  const withDeclarations = (declarations: Handlers<Tools>) =>
    Layer.merge(
      toolkit.toLayer(routed(toolkitId, toolkit, declarations, checkedHandlers(declarations))),
      Layer.succeed(DeclaredTools, declaredTools(toolkitId, toolkit, declarations)),
    );
  return handlersLayer(
    Effect.isEffect(build)
      ? Layer.unwrap(Effect.map(build, withDeclarations))
      : withDeclarations(build),
  );
};
