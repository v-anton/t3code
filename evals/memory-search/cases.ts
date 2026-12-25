import type { MemoryKind, MemorySaveInput, MemoryScope } from "@t3tools/contracts/memory";

export const categories = ["exact", "paraphrase", "scoped", "contradiction", "negative"] as const;
export type Category = (typeof categories)[number];

export interface SearchCase {
  readonly id: string;
  readonly category: Category;
  readonly source: string;
  readonly query: string;
  /** The project searched from. */
  readonly scopeKey?: string;
  /** The directory searched from, inside the project. */
  readonly pathPrefix?: string;
  /** The memory that answers the query. A `negative` case has none and must find nothing. */
  readonly expectedKey?: string;
  /** Memories that must not be listed anywhere. */
  readonly forbiddenKeys: ReadonlyArray<string>;
}

export interface CorpusMemory {
  readonly key: string;
  readonly daysAgo: number;
  readonly input: Omit<MemorySaveInput, "body" | "supersedesId" | "provenance">;
  /** The key of the memory this one replaces. */
  readonly supersedes?: string;
  /** Saved by the run that is rolled back before the searches. */
  readonly rolledBack?: boolean;
}

const APP = "acme/app";
const inApp: MemoryScope = { type: "project", scopeKey: APP };
const everywhere: MemoryScope = { type: "global" };

interface Fact {
  readonly key: string;
  readonly query: string;
  readonly title: string;
  readonly summary: string;
  readonly symbols?: ReadonlyArray<string>;
  readonly cues?: ReadonlyArray<string>;
  readonly kind?: MemoryKind;
  readonly scope?: MemoryScope;
}

const exactFacts: ReadonlyArray<Fact> = [
  {
    key: "env-cache-ttl",
    query: "ACME_CACHE_TTL_MS",
    title: "Asset cache lifetime",
    summary: "Raise it in staging only. Production relies on five minutes.",
    symbols: ["ACME_CACHE_TTL_MS"],
  },
  {
    key: "env-cache-size",
    query: "ACME_CACHE_MAX_BYTES",
    title: "Asset cache size",
    summary: "The container is killed when this is above half of its memory.",
    symbols: ["ACME_CACHE_MAX_BYTES"],
  },
  {
    key: "env-preview-origin",
    query: "PREVIEW_ORIGIN_ALLOWLIST",
    title: "Preview hosts",
    summary: "Add a host here before a preview deployment can call the API.",
    symbols: ["PREVIEW_ORIGIN_ALLOWLIST"],
  },
  {
    key: "flag-shard",
    query: "--shard-by-weight",
    title: "Balanced test shards",
    summary: "Splits the suite by past duration, so no shard waits on one slow file.",
    symbols: ["--shard-by-weight"],
  },
  {
    key: "flag-skip-assets",
    query: "--skip-asset-upload",
    title: "Dry run of a release",
    summary: "Builds the release and leaves the CDN alone.",
    symbols: ["--skip-asset-upload"],
  },
  {
    key: "flag-frozen",
    query: "what does --frozen-lockfile do",
    title: "CI installs",
    summary: "CI passes it, so an outdated lockfile fails the build.",
    symbols: ["--frozen-lockfile"],
  },
  {
    key: "table-invoice-lines",
    query: "billing_invoice_lines",
    title: "Invoice rows are append-only",
    summary: "Correct a row by adding a negative one.",
    symbols: ["billing_invoice_lines"],
  },
  {
    key: "table-session-audit",
    query: "session_audit_events",
    title: "Sign-in history",
    summary: "Partitioned by month. Drop a partition to delete old rows.",
    symbols: ["session_audit_events"],
  },
  {
    key: "index-orders",
    query: "idx_orders_tenant_created",
    title: "Order list index",
    summary: "The order list scans every tenant without it.",
    symbols: ["idx_orders_tenant_created"],
  },
  {
    key: "symbol-billing-zone",
    query: "resolveBillingZone",
    title: "Invoice dates",
    summary: "Every invoice date goes through this function, never through the server's zone.",
    symbols: ["resolveBillingZone"],
  },
  {
    key: "symbol-thread-order",
    query: "useStableThreadOrder",
    title: "Rows that hold still",
    summary: "Keeps the list from jumping while results arrive.",
    symbols: ["useStableThreadOrder"],
  },
  {
    key: "symbol-lease-error",
    query: "WorktreeLeaseExpiredError",
    title: "Lost checkout leases",
    summary: "Retry once. A second failure means another run owns the checkout.",
    symbols: ["WorktreeLeaseExpiredError"],
  },
  {
    key: "error-stale-snapshot",
    query: "ERR_SNAPSHOT_STALE_412",
    title: "Reload after a conflict",
    summary: "The client is behind the server. Fetch the page again and replay the edit.",
    symbols: ["ERR_SNAPSHOT_STALE_412"],
  },
  {
    key: "constant-diff-lines",
    query: "MAX_INLINE_DIFF_LINES",
    title: "Large diffs open in a page",
    summary: "Above this the chat shows a link, because the row takes seconds to lay out.",
    symbols: ["MAX_INLINE_DIFF_LINES"],
  },
  {
    key: "file-rate-limits",
    query: "infra/edge/rate-limits.toml",
    title: "Edge limits",
    summary: "A change here needs an edge deploy. An API deploy does not pick it up.",
    symbols: ["infra/edge/rate-limits.toml"],
  },
  {
    key: "header-budget",
    query: "x-acme-request-budget",
    title: "Request deadlines",
    summary: "Holds the milliseconds left. Pass it on to every service you call.",
    symbols: ["x-acme-request-budget"],
  },
  {
    key: "package-wire-codec",
    query: "@acme/wire-codec",
    title: "Binary messages",
    summary: "Publish it before the server and the clients that need the new message.",
    symbols: ["@acme/wire-codec"],
  },
  {
    // In lowercase it is not split into words, so only the substring index can find it.
    key: "part-of-cursor-symbol",
    query: "snapshotcursor",
    title: "Old page links",
    summary: "Still reads links from before March. Do not delete it.",
    symbols: ["decodeSnapshotCursorV2"],
  },
  {
    key: "part-of-jitter-column",
    query: "retry_jitter",
    title: "Webhook delays",
    summary: "Spreads deliveries out after an outage.",
    symbols: ["webhook_retry_jitter_ms"],
  },
  {
    key: "symbol-in-a-question",
    query: "where is isPreviewDeployment used",
    title: "Preview checks",
    summary: "Mail and payments call it to stay off outside production.",
    symbols: ["isPreviewDeployment"],
  },
];

const paraphraseFacts: ReadonlyArray<Fact> = [
  {
    key: "stop-servers",
    query: "how should I terminate a background process I started?",
    title: "Stop dev servers by captured PID",
    summary: "Save the PID when you spawn a server, and stop only that one.",
    symbols: ["pkill"],
    cues: ["terminate process", "background task", "shared machine"],
    kind: "pitfall",
  },
  {
    key: "billing-utc",
    query: "why are invoice dates off by one on my laptop?",
    title: "Billing tests need UTC",
    summary: "Export TZ=UTC first, or snapshots shift by a day east of Greenwich.",
    cues: ["timezone", "date off by one", "fails locally", "invoice"],
    kind: "pitfall",
  },
  {
    key: "comparison-tables",
    query: "list the pros and cons of both approaches",
    title: "Show options in a table",
    summary: "Put choices side by side, with the recommended one first.",
    cues: ["compare", "pros and cons", "trade-offs"],
    kind: "preference",
    scope: everywhere,
  },
  {
    key: "column-rollout",
    query: "how do I ship a schema change without breaking a rollback?",
    title: "Add columns one release early",
    summary: "The previous version must still start against the new table.",
    cues: ["schema change", "backwards compatible", "deploy order", "rollback"],
    kind: "workflow",
  },
  {
    key: "lockfile-conflict",
    query: "merge conflict in the dependency versions file",
    title: "Regenerate pnpm-lock.yaml",
    summary: "Take either side, then install again. Never edit it by hand.",
    symbols: ["pnpm-lock.yaml"],
    cues: ["merge conflict", "dependency versions"],
    kind: "workflow",
  },
  {
    key: "scratch-files",
    query: "where can I save temporary experiments?",
    title: "Keep scratch work out of the repo",
    summary: "Throwaway scripts and notes go to /home/user/scratch.",
    cues: ["temporary files", "experiments", "where to save"],
    kind: "preference",
    scope: everywhere,
  },
  {
    key: "search-fallback",
    query: "search is slow on an old sqlite install",
    title: "Lookup without trigram support",
    summary: "Builds that lack it skip the index and read the whole table.",
    cues: ["slow search", "old sqlite", "missing index"],
    kind: "fact",
  },
  {
    key: "live-database",
    query: "can I point my dev build at real user data?",
    title: "Copy the live database first",
    summary: "Work on a copy of /home/user/.acme/state.sqlite, never on the file itself.",
    symbols: ["/home/user/.acme/state.sqlite"],
    cues: ["production data", "real user data", "corruption"],
    kind: "pitfall",
  },
  {
    key: "single-origin",
    query: "my phone cannot connect to the dev site",
    title: "Leave VITE_API_URL unset",
    summary: "Setting it bakes localhost into the bundle. The proxy already handles the API.",
    symbols: ["VITE_API_URL"],
    cues: ["phone cannot connect", "remote browser", "dev server"],
    kind: "pitfall",
  },
  {
    key: "bounded-scripts",
    query: "a job died with exit 137, what happened?",
    title: "Bound every loop script",
    summary: "Cap items, time and memory. An unbounded replay took other sessions down.",
    cues: ["out of memory", "exit 137", "killed job"],
    kind: "pitfall",
  },
  {
    key: "css-animations",
    query: "laptop fans get loud while the app sits idle",
    title: "No looping CSS animations",
    summary: "A spinner that repaints each frame keeps the GPU busy.",
    cues: ["fan noise", "battery drain", "idle cpu", "high refresh display"],
    kind: "pitfall",
  },
  {
    key: "review-captures",
    query: "what proof does a visual change need in review?",
    title: "Attach before and after images",
    summary: "Upload them to the pull request. Never commit them.",
    cues: ["screenshot", "visual change", "proof", "code review"],
    kind: "workflow",
  },
  {
    key: "lint-script",
    query: "the linter complains about an unknown plugin",
    title: "Run checks through the project script",
    summary: "The bare command does not load the Effect rules.",
    symbols: ["vp run check"],
    cues: ["linter error", "unknown plugin", "oxlint"],
    kind: "workflow",
  },
  {
    key: "key-rotation",
    query: "users see 401 invalid signature after we rotate keys",
    title: "Keep two signing keys for 15 minutes",
    summary: "Open sockets still present the previous one.",
    cues: ["invalid signature", "401", "rotate keys"],
    kind: "decision",
  },
  {
    key: "node-one-liner",
    query: "cannot find module effect in a quick one-liner",
    title: "Evaluate snippets inside a package",
    summary: "The repo root has no dependencies of its own, so node -e fails there.",
    symbols: ["node -e"],
    cues: ["cannot find module", "one-liner", "import error"],
    kind: "pitfall",
  },
  {
    key: "clock-format",
    query: "which time style goes in the weekly report?",
    title: "Write 24-hour times",
    summary: "Use 14:30, and 2026-12-25 for dates.",
    cues: ["time style", "am pm", "report format"],
    kind: "preference",
    scope: everywhere,
  },
  {
    key: "free-port",
    query: "address already in use when I start a second instance",
    title: "Ask acme ports for a free port",
    summary: "Fixed ones clash when two checkouts run.",
    symbols: ["acme ports"],
    cues: ["address already in use", "EADDRINUSE", "second instance"],
    kind: "workflow",
  },
  {
    key: "tool-retention",
    query: "why is the command output missing from last month's thread?",
    title: "Tool results expire after 30 days",
    summary: "Write what must last into a message.",
    cues: ["missing output", "old thread", "command output", "retention"],
    kind: "fact",
  },
  {
    key: "comment-style",
    query: "how much documentation should I put inside functions?",
    title: "Default to no comment",
    summary: "Explain a constraint the code cannot show, in one to four lines.",
    cues: ["inline documentation", "docstring", "comments in functions"],
    kind: "preference",
    scope: everywhere,
  },
  {
    key: "native-modules",
    query: "electron hangs when the desktop app launches",
    title: "Load native modules in a worker",
    summary: "A crash in screen capture took the main process down.",
    cues: ["electron freeze", "app hangs", "launch", "addon"],
    kind: "decision",
  },
];

// The same five facts in four places. `apps/web` is also a string prefix of `apps/website`.
const places = [
  {
    key: "api",
    scope: { type: "project", scopeKey: "acme/api" },
    test: "vp test run --project api",
    port: 4100,
    deploy: "scripts/ship-api.sh",
    flags: "config/flags.toml",
    tracker: "backend-prod",
  },
  {
    key: "site",
    scope: { type: "project", scopeKey: "acme/site" },
    test: "pnpm astro test",
    port: 4200,
    deploy: "scripts/publish.ts",
    flags: "src/flags.json",
    tracker: "marketing-prod",
  },
  {
    key: "app-web",
    scope: { type: "path", scopeKey: APP, pathPrefix: "apps/web" },
    test: "vp test run --browser",
    port: 4300,
    deploy: "scripts/ship-client.sh",
    flags: "client/flags.ts",
    tracker: "client-prod",
  },
  {
    key: "app-website",
    scope: { type: "path", scopeKey: APP, pathPrefix: "apps/website" },
    test: "vp test run --static",
    port: 4400,
    deploy: "scripts/ship-pages.sh",
    flags: "content/flags.yaml",
    tracker: "pages-prod",
  },
] as const;
type Place = (typeof places)[number];

const topics: ReadonlyArray<{
  readonly key: string;
  readonly query: string;
  readonly title: string;
  readonly summary: (place: Place) => string;
}> = [
  {
    key: "tests",
    query: "what is the unit test command here?",
    title: "Unit test command",
    summary: ({ test }) => `Run the unit tests with ${test}.`,
  },
  {
    key: "port",
    query: "which local port does the dev server listen on?",
    title: "Local dev port",
    summary: ({ port }) => `The dev server listens on port ${port}.`,
  },
  {
    key: "deploy",
    query: "how do I deploy to staging?",
    title: "Staging deploy",
    summary: ({ deploy }) => `Deploy to staging with ${deploy}.`,
  },
  {
    key: "flags",
    query: "where are the feature flags defined?",
    title: "Feature flag file",
    summary: ({ flags }) => `Feature flags are defined in ${flags}.`,
  },
  {
    key: "tracker",
    query: "which error tracker project do crashes go to?",
    title: "Error tracker project",
    summary: ({ tracker }) => `Crashes go to the ${tracker} project.`,
  },
];

interface History {
  readonly key: string;
  readonly query: string;
  readonly title: string;
  /** Oldest first. Each summary replaced the one before it. */
  readonly summaries: ReadonlyArray<string>;
}

// The last summary is current.
const superseded: ReadonlyArray<History> = [
  {
    key: "package-manager",
    query: "which package manager installs dependencies?",
    title: "Package manager",
    summaries: ["Install packages with yarn.", "Install packages with pnpm."],
  },
  {
    key: "postgres-port",
    query: "which port does postgres use locally?",
    title: "Postgres port",
    summaries: [
      "Local Postgres uses port 5432.",
      "Local Postgres uses port 5433.",
      "Local Postgres uses port 5439.",
    ],
  },
  {
    key: "release-branch",
    query: "which branch do we cut releases from?",
    title: "Release branch",
    summaries: ["Cut releases from develop.", "Cut releases from main."],
  },
  {
    key: "web-bundler",
    query: "what bundler builds the web client?",
    title: "Web bundler",
    summaries: ["Webpack builds the web client.", "Vite builds the web client."],
  },
  {
    key: "service-header",
    query: "what auth header do internal services expect?",
    title: "Service auth header",
    summaries: [
      "Internal services expect X-Api-Client.",
      "Internal services expect a signed X-Acme-Caller.",
    ],
  },
  {
    key: "compaction",
    query: "when does context compaction start?",
    title: "Context compaction",
    summaries: [
      "Compaction starts at 50 percent of the window.",
      "Compaction starts at 65 percent of the window.",
    ],
  },
  {
    key: "crash-reports",
    query: "is stderr included in crash reports?",
    title: "Crash report contents",
    summaries: ["Crash reports include raw stderr.", "Crash reports never include stderr."],
  },
  {
    key: "upload-storage",
    query: "where are uploaded files stored?",
    title: "Uploaded files",
    summaries: [
      "Uploads are stored on the server's disk.",
      "Uploads are stored in the database.",
      "Uploads are stored in object storage.",
    ],
  },
  {
    key: "coverage-gate",
    query: "does low coverage fail the build?",
    title: "Coverage gate",
    summaries: [
      "Coverage under 80 percent fails the build.",
      "Coverage is only reported and does not fail the build.",
    ],
  },
  {
    key: "support-window",
    query: "how many mobile releases do we support?",
    title: "Mobile support window",
    summaries: ["Support the last 3 mobile releases.", "Support the last 5 mobile releases."],
  },
];

// The first summary is current again: the rolled-back run saved every later one.
const rolledBack: ReadonlyArray<History> = [
  {
    key: "job-queue",
    query: "what do background jobs run on?",
    title: "Background jobs",
    summaries: ["Background jobs run on the Postgres queue.", "Background jobs run on Redis."],
  },
  {
    key: "date-library",
    query: "which library do we format dates with?",
    title: "Date formatting library",
    summaries: ["Format dates with Intl.", "Format dates with Moment."],
  },
  {
    key: "session-lifetime",
    query: "how long do login sessions last?",
    title: "Login session lifetime",
    summaries: ["Sessions last 30 days.", "Sessions last 90 days."],
  },
  {
    key: "webhook-retries",
    query: "how many times are webhooks retried?",
    title: "Webhook retry limit",
    summaries: ["Failed webhooks are retried 5 times.", "Failed webhooks are retried 12 times."],
  },
  {
    key: "default-theme",
    query: "what is the default color theme?",
    title: "Default color theme",
    summaries: ["New users follow the system theme.", "New users start in the dark theme."],
  },
  {
    key: "product-search",
    query: "what powers product search?",
    title: "Product search engine",
    summaries: ["Postgres powers product search.", "Elasticsearch powers product search."],
  },
  {
    key: "log-format",
    query: "what format are server logs written in?",
    title: "Server log format",
    summaries: ["Server logs are JSON lines.", "Server logs are plain text."],
  },
  {
    key: "node-version",
    query: "which node version does CI use?",
    title: "CI Node version",
    summaries: ["CI uses Node 24.", "CI uses Node 22.", "CI uses Node 26."],
  },
  {
    key: "money-rounding",
    query: "how do we round money amounts?",
    title: "Money rounding",
    summaries: [
      "Round money amounts half to even.",
      "Round money amounts half up.",
      "Round money amounts down.",
    ],
  },
  {
    key: "receipt-email",
    query: "which provider sends receipt emails?",
    title: "Receipt email provider",
    summaries: ["Receipt emails go through Postmark.", "Receipt emails go through Mailgun."],
  },
];

// Many share an ordinary word or two with stored memories, such as `index`, `table` or `guard`.
const unrelatedQueries: Readonly<Record<string, string>> = {
  "kubernetes-certificates": "kubernetes ingress certificate renewal with cert-manager",
  "terraform-lock": "terraform state lock stuck on the eks node group",
  "rust-macro": "write a rust proc macro derive attribute",
  "pandas-pivot": "pandas multiindex pivot table aggregation",
  "unity-shader": "unity shader graph fresnel rim lighting",
  "shopify-liquid": "shopify liquid template for a gift card page",
  "salesforce-apex": "salesforce apex governor limits in a bulk trigger",
  "kafka-rebalance": "kafka consumer group rebalance is sticky",
  "blender-bevel": "blender bevel modifier python script",
  "snowflake-credits": "snowflake warehouse auto suspend credits",
  "flutter-router": "flutter riverpod nested router transitions",
  "ansible-vault": "ansible inventory variables per host",
  "solidity-guard": "solidity reentrancy guard for a token vault",
  "elasticsearch-rollover": "elasticsearch index lifecycle rollover policy",
  "spark-zorder": "spark delta lake vacuum and zorder",
  "haskell-monads": "haskell monad transformer stack",
  "meeting-room": "book a meeting room for thursday afternoon",
  "translate-email": "translate this welcome letter to portuguese",
  "weather-lisbon": "will it rain in lisbon tomorrow",
  "opengl-framebuffer": "opengl framebuffer multisample texture attachment",
};

const memoriesOf = (facts: ReadonlyArray<Fact>): ReadonlyArray<CorpusMemory> =>
  facts.map(({ key, title, summary, symbols, cues, kind = "fact", scope = inApp }, index) => ({
    key,
    daysAgo: 3 + index * 4,
    input: {
      scope,
      kind,
      title,
      summary,
      ...(symbols === undefined ? {} : { symbols }),
      ...(cues === undefined ? {} : { cues }),
    },
  }));

const casesOf = (
  category: Category,
  source: string,
  facts: ReadonlyArray<Fact>,
): ReadonlyArray<SearchCase> =>
  facts.map(({ key, query }) => ({
    id: key,
    category,
    source,
    query,
    scopeKey: APP,
    expectedKey: key,
    forbiddenKeys: [],
  }));

const historyKeys = ({ key, summaries }: History) => summaries.map((_, index) => `${key}#${index}`);

const memoriesOfHistories = (
  histories: ReadonlyArray<History>,
  options: { readonly rolledBack: boolean },
): ReadonlyArray<CorpusMemory> =>
  histories.flatMap((history) => {
    const keys = historyKeys(history);
    return history.summaries.map((summary, index): CorpusMemory => {
      const previous = keys[index - 1];
      return {
        key: keys[index]!,
        daysAgo: 60 - index * 25,
        input: { scope: inApp, kind: "decision", title: history.title, summary },
        ...(previous === undefined ? {} : { supersedes: previous }),
        ...(options.rolledBack && index > 0 ? { rolledBack: true } : {}),
      };
    });
  });

const casesOfHistories = (
  histories: ReadonlyArray<History>,
  source: string,
  current: 0 | -1,
): ReadonlyArray<SearchCase> =>
  histories.map((history) => {
    const keys = historyKeys(history);
    const expectedKey = keys.at(current)!;
    return {
      id: history.key,
      category: "contradiction",
      source,
      query: history.query,
      scopeKey: APP,
      expectedKey,
      forbiddenKeys: keys.filter((key) => key !== expectedKey),
    };
  });

const scopedKey = (topic: { readonly key: string }, place: Place) => `${topic.key}@${place.key}`;

const planted: ReadonlyArray<CorpusMemory> = [
  ...memoriesOf(exactFacts),
  ...memoriesOf(paraphraseFacts),
  ...places.flatMap((place, index) =>
    topics.map((topic): CorpusMemory => ({
      key: scopedKey(topic, place),
      daysAgo: 5 + index * 10,
      input: {
        scope: place.scope,
        kind: "workflow",
        title: topic.title,
        summary: topic.summary(place),
      },
    })),
  ),
  ...memoriesOfHistories(superseded, { rolledBack: false }),
  ...memoriesOfHistories(rolledBack, { rolledBack: true }),
];

export const cases: ReadonlyArray<SearchCase> = [
  ...casesOf("exact", "Synthetic: an agent looks up a name it read in the code.", exactFacts),
  ...casesOf(
    "paraphrase",
    "Synthetic: the question uses other words than the memory's title.",
    paraphraseFacts,
  ),
  ...places.flatMap((place) =>
    topics.map((topic): SearchCase => ({
      id: scopedKey(topic, place),
      category: "scoped",
      source: "Synthetic: four places hold nearly the same fact.",
      query: topic.query,
      scopeKey: place.scope.scopeKey,
      ...(place.scope.type === "path" ? { pathPrefix: `${place.scope.pathPrefix}/src` } : {}),
      expectedKey: scopedKey(topic, place),
      forbiddenKeys: places
        .filter((other) => other.scope.scopeKey !== place.scope.scopeKey)
        .map((other) => scopedKey(topic, other)),
    })),
  ),
  ...casesOfHistories(superseded, "Synthetic: a later memory replaced this fact.", -1),
  ...casesOfHistories(
    rolledBack,
    "Synthetic: a run replaced this fact, and the user rolled the run back.",
    0,
  ),
  ...Object.entries(unrelatedQueries).map(([id, query]): SearchCase => ({
    id,
    category: "negative",
    source: "Synthetic: nothing stored is about this.",
    query,
    scopeKey: APP,
    forbiddenKeys: [],
  })),
];

const subjects =
  "attachment backoff branch build buffer cache checkout client clipboard composer cursor deploy diff download editor export filter header heartbeat histogram import index job keybinding layout lease list log message migration modal notification order outbox page parser payment permission port preview project queue release report request retry route schema scroll search server session settings sidebar snapshot socket table task template terminal test theme thread timeout token toolbar upload user validator viewer webhook worker".split(
    " ",
  );
const actions =
  "batches blocks bounds clears closes copies defers drops evicts filters flushes groups guards holds hides joins limits merges normalizes persists replays reuses rewrites skips sorts splits streams trims validates waits".split(
    " ",
  );
const suffixes = "Adapter Cache Controller Guard Handler Loader Registry Store Watcher".split(" ");
const kinds: ReadonlyArray<MemoryKind> = [
  "fact",
  "decision",
  "pitfall",
  "workflow",
  "preference",
  "reference",
];
// Half of the corpus is in the project most cases search.
const fillerScopes: ReadonlyArray<MemoryScope> = [
  inApp,
  inApp,
  { type: "path", scopeKey: APP, pathPrefix: "apps/web" },
  { type: "path", scopeKey: APP, pathPrefix: "apps/website" },
  { type: "path", scopeKey: APP, pathPrefix: "apps/server" },
  { type: "project", scopeKey: "acme/api" },
  { type: "project", scopeKey: "acme/api" },
  { type: "project", scopeKey: "acme/site" },
  { type: "project", scopeKey: "acme/site" },
  everywhere,
];

/** Mulberry32. Written out, so an upgrade of a random library cannot change the corpus. */
const seededRandom = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

const fillerMemories = (count: number): ReadonlyArray<CorpusMemory> => {
  const random = seededRandom(185);
  const pick = <A>(values: ReadonlyArray<A>) => values[Math.floor(random() * values.length)]!;
  const capitalize = (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
  return Array.from({ length: count }, (_, index) => {
    const [first, second, third] = [pick(subjects), pick(subjects), pick(subjects)];
    const action = pick(actions);
    const symbol = `${first}${capitalize(second)}${pick(suffixes)}`;
    return {
      key: `filler-${index}`,
      daysAgo: 1 + Math.floor(random() * 179),
      input: {
        scope: pick(fillerScopes),
        kind: pick(kinds),
        title: `${capitalize(first)} ${second} ${action} the ${third}`,
        // `save` folds memories that say nearly the same, unless their numbers differ.
        summary: `${symbol} ${action} each ${second} before the ${third} changes. See note ${index}.`,
        symbols: [symbol],
        cues: [first, `${second} ${third}`],
      },
    };
  });
};

// A history leaves one memory active, whatever its length.
const plantedActive =
  exactFacts.length +
  paraphraseFacts.length +
  places.length * topics.length +
  superseded.length +
  rolledBack.length;

/** Memories to save, oldest first, that leave `scale` of them active once the run is rolled back. */
export const buildCorpus = (scale: number): ReadonlyArray<CorpusMemory> =>
  [...planted, ...fillerMemories(scale - plantedActive)].toSorted((a, b) => b.daysAgo - a.daysAgo);
