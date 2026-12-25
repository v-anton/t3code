import { MemoryId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type MemoryCard,
  MemoryKind,
  MemoryListRpcInput,
  type MemoryRecord,
  MemoryNativeSource,
  MemorySaveInput,
  type MemoryScope,
  MemorySearchInput,
  MemoryStatus,
} from "@t3tools/contracts/memory";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerConfig from "../config.ts";
import * as MemoryService from "../memory/MemoryService.ts";
import { nativeMemoryDir } from "../memory/nativeMemoryDir.ts";
import { expandHomePath } from "../os-jank.ts";
import { type CliAuthLocationFlags, projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { jsonFlag, printJson } from "./thread.ts";

const isMemoryError = Schema.is(
  Schema.Union([
    MemoryService.MemoryStorageError,
    MemoryService.MemoryNotFoundError,
    MemoryService.MemoryIoError,
  ]),
);

const usageError = (userMessage: string) =>
  new CliError.UserError({ cause: "memory-usage", userMessage });

/** Memories live in this environment's database, so these commands work with or without a server. */
const withMemories = Effect.fn("cli.memory.withMemories")(function* <A, E, R>(
  flags: CliAuthLocationFlags,
  run: (memories: MemoryService.MemoryService["Service"]) => Effect.Effect<A, E, R>,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
  });
  const { layerCliConfig } = yield* Effect.promise(() => import("../persistence/Sqlite.ts"));
  return yield* MemoryService.MemoryService.pipe(
    Effect.flatMap(run),
    Effect.catchIf(isMemoryError, (error) =>
      Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
    ),
    Effect.provide(
      MemoryService.layer.pipe(
        Layer.provide(layerCliConfig),
        Layer.provideMerge(ServerConfig.layer(config)),
        // Migrations log to stdout, where --json prints.
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
    Effect.provideService(Logger.LogToStderr, true),
  );
});

/** Holds the flags to the limits the other clients have. */
const decodeInput = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (input: unknown): Effect.Effect<S["Type"], CliError.UserError> =>
    decode(input).pipe(
      Effect.mapError(
        (error) => new CliError.UserError({ cause: error, userMessage: error.message }),
      ),
    );
};
const decodeSaveInput = decodeInput(MemorySaveInput);
const decodeSearchInput = decodeInput(MemorySearchInput);
const decodeListInput = decodeInput(MemoryListRpcInput);

const present = (fields: Readonly<Record<string, Option.Option<unknown>>>) =>
  Object.fromEntries(
    Object.entries(fields).flatMap(([name, value]) =>
      Option.isSome(value) ? [[name, value.value]] : [],
    ),
  );

const scopeLabel = (scope: MemoryScope) =>
  scope.type === "global"
    ? "global"
    : scope.type === "project"
      ? scope.scopeKey
      : `${scope.scopeKey} (${scope.pathPrefix})`;

const formatCard = (memory: MemoryCard | MemoryRecord) =>
  [
    [
      memory.id,
      memory.kind,
      scopeLabel(memory.scope),
      ...(memory.pinned ? ["pinned"] : []),
      ...("status" in memory && memory.status !== "active" ? [memory.status] : []),
    ].join("  "),
    `  ${memory.title}`,
    `  ${memory.summary}`,
  ].join("\n");

const formatCards = (memories: ReadonlyArray<MemoryCard | MemoryRecord>) =>
  memories.length === 0 ? "No memories found." : memories.map(formatCard).join("\n\n");

const textFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withSchema(TrimmedNonEmptyString),
    Flag.withDescription(description),
    Flag.optional,
  );
const scopeKeyFlag = (description: string) =>
  textFlag("scope-key", `${description} \`t3 memory list\` shows the keys in use.`);
const kindFlag = Flag.Literals("kind", MemoryKind.literals);
const limitFlag = (max: number) =>
  Flag.Int("limit").pipe(
    Flag.withDescription(`Show at most this many, 1 to ${max}.`),
    Flag.optional,
  );
const idArgument = Argument.String("id").pipe(
  Argument.withSchema(MemoryId),
  Argument.withDescription("Memory id."),
);

const searchCommand = Command.make("search", {
  ...projectLocationFlags,
  query: Argument.String("query").pipe(Argument.withDescription("Words to look for.")),
  scopeKey: scopeKeyFlag(
    "Search one project and the global memories, for example github.com/owner/repo. Defaults to every project.",
  ),
  cwd: textFlag(
    "cwd",
    "A folder in the project, from the root of its repository. Memories about it come first.",
  ),
  kind: kindFlag.pipe(Flag.withDescription("Only this kind."), Flag.optional),
  limit: limitFlag(20),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Search the memories agents share."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* decodeSearchInput({
        query: flags.query,
        ...present({
          scopeKey: flags.scopeKey,
          cwdPath: flags.cwd,
          kind: flags.kind,
          limit: flags.limit,
        }),
      });
      const hits = yield* withMemories(flags, (memories) => memories.search(input));
      yield* flags.json
        ? printJson({ hits })
        : Console.log(formatCards(hits.map((hit) => hit.card)));
    }),
  ),
);

const listCommand = Command.make("list", {
  ...projectLocationFlags,
  scopeKey: scopeKeyFlag("List one project and the global memories. Defaults to every project."),
  kind: kindFlag.pipe(Flag.withDescription("Only this kind."), Flag.optional),
  status: Flag.Literals("status", MemoryStatus.literals).pipe(
    Flag.withDescription("Only memories in this state. Defaults to active."),
    Flag.withDefault("active"),
  ),
  pinned: Flag.Boolean("pinned").pipe(
    Flag.withDescription("Only pinned memories."),
    Flag.withDefault(false),
  ),
  limit: limitFlag(500),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List memories, pinned and newest first."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = yield* decodeListInput({
        status: flags.status,
        pinnedOnly: flags.pinned,
        ...present({ scopeKey: flags.scopeKey, kind: flags.kind, limit: flags.limit }),
      });
      const memories = yield* withMemories(flags, (service) => service.list(input));
      yield* flags.json ? printJson({ memories }) : Console.log(formatCards(memories));
    }),
  ),
);

const getCommand = Command.make("get", {
  ...projectLocationFlags,
  id: idArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Print one memory in full."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const [memory] = yield* withMemories(flags, (memories) => memories.get([flags.id]));
      if (memory === undefined) return yield* usageError(`No memory has the ID ${flags.id}.`);
      yield* flags.json
        ? printJson({ memory })
        : Console.log(`${formatCard(memory)}\n\n${memory.body}`);
    }),
  ),
);

const SCOPE_FLAG_RULES = {
  global: "takes no --scope-key or --path-prefix",
  project: "needs --scope-key and takes no --path-prefix",
  path: "needs --scope-key and --path-prefix",
} as const;

/** Refuses flags that disagree, since a dropped `--scope-key` would share a memory everywhere. */
const saveScope = (flags: {
  readonly scope: Option.Option<MemoryScope["type"]>;
  readonly scopeKey: Option.Option<string>;
  readonly pathPrefix: Option.Option<string>;
}): Effect.Effect<MemoryScope, CliError.UserError> => {
  const scopeKey = Option.getOrUndefined(flags.scopeKey);
  const pathPrefix = Option.getOrUndefined(flags.pathPrefix);
  const type = Option.getOrElse(flags.scope, () =>
    pathPrefix !== undefined ? "path" : scopeKey !== undefined ? "project" : "global",
  );
  if (type === "global" && scopeKey === undefined && pathPrefix === undefined) {
    return Effect.succeed({ type });
  }
  if (type === "project" && scopeKey !== undefined && pathPrefix === undefined) {
    return Effect.succeed({ type, scopeKey });
  }
  if (type === "path" && scopeKey !== undefined && pathPrefix !== undefined) {
    return Effect.succeed({ type, scopeKey, pathPrefix });
  }
  return Effect.fail(usageError(`--scope ${type} ${SCOPE_FLAG_RULES[type]}.`));
};

const saveCommand = Command.make("save", {
  ...projectLocationFlags,
  title: Flag.String("title").pipe(Flag.withDescription("A short name, up to 120 characters.")),
  summary: Flag.String("summary").pipe(
    Flag.withDescription("One line that says when it matters, up to 240 characters."),
  ),
  body: Flag.String("body").pipe(Flag.withDescription("The memory, up to 4000 characters.")),
  kind: kindFlag.pipe(Flag.withDescription("What kind of memory it is.")),
  scope: Flag.Literals("scope", ["global", "project", "path"]).pipe(
    Flag.withDescription(
      "Who sees it: every project, one project, or one folder of a project. Follows --scope-key and --path-prefix when left out.",
    ),
    Flag.optional,
  ),
  scopeKey: scopeKeyFlag("The project it belongs to, for example github.com/owner/repo."),
  pathPrefix: textFlag(
    "path-prefix",
    "The folder it belongs to, from the root of the repository, for example apps/web.",
  ),
  symbols: Flag.String("symbol").pipe(
    Flag.withDescription("A name from the code that should find it. Repeat for more, up to 12."),
    Flag.atLeast(0),
  ),
  cues: Flag.String("cue").pipe(
    Flag.withDescription("Another phrase that should find it. Repeat for more, up to 12."),
    Flag.atLeast(0),
  ),
  pin: Flag.Boolean("pin").pipe(
    Flag.withDescription("Always tell agents about it."),
    Flag.withDefault(false),
  ),
  supersedes: Flag.String("supersedes").pipe(
    Flag.withSchema(MemoryId),
    Flag.withDescription("The id of a memory this one replaces."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Save a memory for every agent. Refuses passwords and keys."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = (yield* HostProcess.Environment).T3CODE_THREAD_ID?.trim();
      const input = yield* decodeSaveInput({
        scope: yield* saveScope(flags),
        kind: flags.kind,
        title: flags.title,
        summary: flags.summary,
        body: flags.body,
        symbols: flags.symbols,
        cues: flags.cues,
        ...(flags.pin ? { pinned: true } : {}),
        ...present({ supersedesId: flags.supersedes }),
        // An agent's shell names its thread. What it saves still needs the user's review.
        ...(threadId
          ? {
              origin: "inline",
              provenance: { threadId: ThreadId.make(threadId), runId: null, runOrdinal: null },
            }
          : { origin: "user_ui" }),
      });
      const result = yield* withMemories(flags, (memories) =>
        memories.save(input, { actor: "cli" }),
      );
      if (result.outcome === "rejected_secret") {
        return yield* usageError(`Not saved, because it looks like it holds ${result.reason}.`);
      }
      if (Option.isSome(flags.supersedes) && result.outcome !== "superseded") {
        yield* Console.error(`${flags.supersedes.value} is not active, so nothing was replaced.`);
      }
      if (flags.json || !("memory" in result)) return yield* printJson(result);
      yield* Console.log(
        result.outcome === "deduplicated"
          ? `Already known as ${result.memory.id}.`
          : result.outcome === "superseded"
            ? `Saved ${result.memory.id}, which replaces ${result.replacedId}.`
            : `Saved ${result.memory.id}.`,
      );
    }),
  ),
);

const forgetCommand = Command.make("forget", {
  ...projectLocationFlags,
  id: idArgument,
  reason: textFlag("reason", "Why it is wrong or no longer needed."),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Stop using a memory. It is deleted for good after 30 days."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const memory = yield* withMemories(flags, (memories) =>
        memories.retract({ id: flags.id, actor: "cli", ...present({ reason: flags.reason }) }),
      );
      yield* flags.json ? printJson({ memory }) : Console.log(`Forgot ${memory.id}.`);
    }),
  ),
);

/** A path from the terminal, which starts from the folder the command runs in. */
const resolvePath = Effect.fn("cli.memory.resolvePath")(function* (input: string) {
  const path = yield* Path.Path;
  return path.resolve(yield* HostProcess.WorkingDirectory, yield* expandHomePath(input));
});

const exportCommand = Command.make("export", {
  ...projectLocationFlags,
  scopeKey: scopeKeyFlag("Export one project and the global memories. Defaults to every project."),
  out: textFlag("out", "The file to write. Defaults to one in the data directory's memory folder."),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Write the active memories to a Markdown file."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const scopeKey = Option.getOrUndefined(flags.scopeKey);
      const { memoryMarkdownPath } = yield* Effect.promise(
        () => import("../memory/memoryScope.ts"),
      );
      const result = yield* withMemories(
        flags,
        Effect.fn("cli.memory.export")(function* (memories) {
          return yield* memories.exportMarkdown({
            ...(scopeKey === undefined ? {} : { scopeKey }),
            outputPath: Option.isSome(flags.out)
              ? yield* resolvePath(flags.out.value)
              : yield* memoryMarkdownPath(scopeKey),
          });
        }),
      );
      yield* flags.json
        ? printJson(result)
        : Console.log(
            `Exported ${result.count} ${result.count === 1 ? "memory" : "memories"} to ${result.path}`,
          );
    }),
  ),
);

const importCommand = Command.make("import", {
  ...projectLocationFlags,
  from: Flag.Literals("from", MemoryNativeSource.literals).pipe(
    Flag.withDescription("The agent whose own memory files to copy."),
  ),
  path: textFlag(
    "path",
    "The folder to read. Defaults to the agent's own; Claude has one per repository, so run this from the root of yours.",
  ),
  scopeKey: scopeKeyFlag("The project they belong to. Defaults to all projects."),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Copy the memories an agent kept for itself. Leaves its files alone."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const scope: MemoryScope = Option.match(flags.scopeKey, {
        onNone: () => ({ type: "global" }),
        onSome: (scopeKey) => ({ type: "project", scopeKey }),
      });
      const sourceDir = Option.isSome(flags.path)
        ? yield* resolvePath(flags.path.value)
        : yield* nativeMemoryDir(flags.from, yield* HostProcess.WorkingDirectory);
      const result = yield* withMemories(flags, (memories) =>
        memories.importNative({ source: flags.from, sourceDir, scope }),
      );
      const leftOut = result.skipped + result.rejectedSecrets;
      yield* flags.json
        ? printJson({ ...result, sourceDir, scope })
        : Console.log(
            `Read ${sourceDir} into ${scopeLabel(scope)}: ${result.imported} imported, ${result.deduplicated} already known, ${leftOut} left out.${
              leftOut === 0
                ? ""
                : " Notes are left out when they are empty, too long, or hold a password or key."
            }`,
          );
    }),
  ),
);

export const memoryCommand = Command.make("memory").pipe(
  Command.withDescription("Search and manage the memories agents share."),
  Command.withSubcommands([
    searchCommand,
    listCommand,
    getCommand,
    saveCommand,
    forgetCommand,
    exportCommand,
    importCommand,
  ]),
);
