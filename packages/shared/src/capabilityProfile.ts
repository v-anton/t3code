import {
  CapabilityToolkit,
  type CapabilityPreset,
  type CapabilityProfile,
} from "@t3tools/contracts/capabilityProfile";

import { T3_MCP_TOOL_NAMES } from "./t3McpToolPresentation.ts";

/**
 * What one call of a T3 tool can touch, broadest last. Work T3 starts later with modes of its own,
 * such as a scheduled task, is `environment`: it could not carry the caller's profile.
 */
export type ToolEffect =
  | "read"
  | "own-thread"
  | "screen"
  | "start-work"
  | "other-threads"
  | "external"
  | "environment";

export interface ClassifiedTool {
  readonly name: string;
  readonly toolkit: CapabilityToolkit;
  /** Every effect the tool can have, or the one a call has once its arguments are known. */
  readonly effects: ReadonlyArray<ToolEffect>;
}

/**
 * Whose profile a limit is. `link` is what a linked environment asked this one to hold a call to,
 * `unreadable` stands in for one that could not be read.
 */
export type CapabilitySource = "thread" | "provider" | "organization" | "link" | "unreadable";

export interface CapabilityLimit {
  readonly source: CapabilitySource;
  readonly profile: CapabilityProfile;
}

/** Every limit must allow a call. Empty means no profile applies. */
export type CapabilityCeiling = ReadonlyArray<CapabilityLimit>;

const NEVER_DENIED: ReadonlySet<string> = new Set([
  // The result a run was asked for goes through it, so no profile can take it away.
  "t3_submit_output",
  // These only find tools, say what a call would meet, or pass it on to be decided by itself.
  "tool_search",
  "t3_tool_check",
  "tool_call",
  // No agent has it. A link calls it to put a thread its user moved here back under its profiles.
  "t3_thread_import",
]);

const REVIEWER = ["read", "own-thread"] as const satisfies ReadonlyArray<ToolEffect>;
const IMPLEMENTER = [
  ...REVIEWER,
  "screen",
  "start-work",
  "other-threads",
] as const satisfies ReadonlyArray<ToolEffect>;

export const PRESET_EFFECTS: Readonly<Record<CapabilityPreset, ReadonlySet<ToolEffect>>> = {
  off: new Set(),
  reviewer: new Set(REVIEWER),
  implementer: new Set(IMPLEMENTER),
  deployer: new Set<ToolEffect>([...IMPLEMENTER, "external"]),
};

const TOOLKITS: ReadonlySet<string> = new Set(CapabilityToolkit.literals);

/** Names in a profile that are no T3 tool or toolkit. */
export const unknownCapabilityNames = (profile: CapabilityProfile): ReadonlyArray<string> =>
  [...(profile.allow ?? []), ...(profile.deny ?? [])].filter(
    (name) => !TOOLKITS.has(name) && !T3_MCP_TOOL_NAMES.has(name),
  );

const names = (list: ReadonlyArray<string> | undefined, tool: ClassifiedTool) =>
  list !== undefined && (list.includes(tool.name) || list.includes(tool.toolkit));

type LimitRefusal = "denied" | "not-allowed" | "outlives-profile" | "unknown-name";

const refusedBy = (
  { source, profile }: CapabilityLimit,
  tool: ClassifiedTool,
  effect: ToolEffect,
): LimitRefusal | undefined => {
  // A denied name this version does not know may be a tool it has under another name.
  if (profile.deny !== undefined && unknownCapabilityNames({ deny: profile.deny }).length > 0) {
    return "unknown-name";
  }
  if (names(profile.deny, tool)) return "denied";
  // An organization's profile holds every thread here, so what such work starts is under it too.
  if (effect === "environment" && source !== "organization") return "outlives-profile";
  if (profile.preset !== "off" && names(profile.allow, tool)) return undefined;
  const allowed =
    profile.preset === undefined
      ? profile.allow === undefined
      : PRESET_EFFECTS[profile.preset].has(effect);
  return allowed ? undefined : "not-allowed";
};

const firstRefusal = (ceiling: CapabilityCeiling, tool: ClassifiedTool, effect: ToolEffect) => {
  for (const limit of ceiling) {
    const refusal = refusedBy(limit, tool, effect);
    if (refusal !== undefined) return { limit, refusal };
  }
  return undefined;
};

export type CapabilityDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly source: CapabilitySource;
      readonly message: string;
    };

const OWNER: Readonly<Record<CapabilitySource, string>> = {
  thread: "This thread's T3 tool profile",
  provider: "The T3 tool profile set on this thread's provider",
  organization: "Your organization's T3 tool profile",
  link: "The T3 tool profile of the thread that made this call",
  unreadable: "A T3 tool profile that T3 Code could not read",
};

const WAY_OUT: Readonly<Record<CapabilitySource, string>> = {
  thread: "the user can change it under T3 tools in the thread's menu or settings",
  provider: "the user can change it under T3 tools in Settings → Providers",
  organization: "an administrator can change it",
  link: "the user can change it on that thread",
  unreadable: "they can check that T3 Code's settings.json is valid, then try again",
};

/** `reviewer`, or what the profile consists of when it has no preset. */
export const capabilityProfileName = (profile: CapabilityProfile): string =>
  profile.preset ?? "custom";

const refusalMessage = (limit: CapabilityLimit, tool: string, refusal: LimitRefusal) => {
  const owner = `${OWNER[limit.source]} (${capabilityProfileName(limit.profile)})`;
  const reason =
    refusal === "unknown-name"
      ? `denies a tool this T3 Code version does not know, so it refuses every T3 tool`
      : refusal === "outlives-profile"
        ? `does not allow ${tool}: what it changes or schedules here would not keep the profile`
        : `does not allow ${tool}`;
  return `${owner} ${reason}. Do the task without it, or tell the user what you needed: ${WAY_OUT[limit.source]}. Do not look for another way to do the same thing.`;
};

/** Whose limit turns T3 tools off altogether, outermost first: no T3 server is attached then. */
export const t3ToolsOffBy = (ceiling: CapabilityCeiling): CapabilitySource | undefined =>
  ceiling.find(({ profile }) => profile.preset === "off")?.source;

export const t3ToolsOffReason = (source: CapabilitySource) =>
  `T3 tools are off. ${OWNER[source]} turned them off: ${WAY_OUT[source]}.`;

/**
 * Whether every limit allows the tool. With all of a tool's effects this answers whether any call
 * can pass, for tool lists; with a call's one effect it answers for that call.
 */
export const decideCapability = (
  ceiling: CapabilityCeiling,
  tool: ClassifiedTool,
): CapabilityDecision => {
  const [outermost] = ceiling;
  if (outermost === undefined || NEVER_DENIED.has(tool.name)) return { allowed: true };
  const refusals = tool.effects.map((effect) => firstRefusal(ceiling, tool, effect));
  if (refusals.includes(undefined)) return { allowed: true };
  // A tool with no effects, which nothing served should be, is refused rather than let through.
  const first = refusals[0] ?? { limit: outermost, refusal: "not-allowed" };
  return {
    allowed: false,
    source: first.limit.source,
    message: refusalMessage(first.limit, tool.name, first.refusal),
  };
};

/** Whether the profile keeps T3 tools to files in the thread's workspace. */
export const limitsPaths = (ceiling: CapabilityCeiling) =>
  ceiling.find(({ profile }) => profile.paths === "workspace");

const allowsEverything = (profile: CapabilityProfile) =>
  profile.preset === undefined && profile.allow === undefined;

/** Everything `inner` allows, `outer` allows. Compares names as written, so it can say no too often, never yes. */
export const capabilityProfileWithin = (
  inner: CapabilityProfile,
  outer: CapabilityProfile,
): boolean => {
  if (outer.paths !== undefined && inner.paths !== outer.paths) return false;
  if (inner.preset === "off" || outer.preset === "off") return inner.preset === "off";
  if (!(outer.deny ?? []).every((name) => inner.deny?.includes(name) === true)) return false;
  if (allowsEverything(outer)) return true;
  if (allowsEverything(inner)) return false;
  if (!(inner.allow ?? []).every((name) => outer.allow?.includes(name) === true)) return false;
  if (inner.preset === undefined) return true;
  const outerEffects = outer.preset === undefined ? undefined : PRESET_EFFECTS[outer.preset];
  return [...PRESET_EFFECTS[inner.preset]].every((effect) => outerEffects?.has(effect) === true);
};

/** Whether a thread under `target` can use no T3 tool that `caller` cannot. */
export const capabilityCeilingWithin = (
  target: CapabilityCeiling,
  caller: CapabilityCeiling,
): boolean =>
  caller.every((outer) =>
    target.some(
      (inner) =>
        // Only an organization's profile can allow `environment` tools.
        (inner.source !== "organization" || outer.source === "organization") &&
        capabilityProfileWithin(inner.profile, outer.profile),
    ),
  );

/** Both sets of profiles, without the ones another already implies. */
export const mergeCapabilityProfiles = (
  current: ReadonlyArray<CapabilityProfile>,
  added: ReadonlyArray<CapabilityProfile>,
): ReadonlyArray<CapabilityProfile> =>
  added.reduce<ReadonlyArray<CapabilityProfile>>(
    (kept, profile) =>
      kept.some((existing) => capabilityProfileWithin(existing, profile))
        ? kept
        : [...kept.filter((existing) => !capabilityProfileWithin(profile, existing)), profile],
    current,
  );
