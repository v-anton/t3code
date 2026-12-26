import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** `off` is more than a limit: no T3 server is attached and no message describes its tools. */
export const CapabilityPreset = Schema.Literals(["off", "reviewer", "implementer", "deployer"]);
export type CapabilityPreset = typeof CapabilityPreset.Type;

/** Groups of T3 tools a profile can name. No tool shares a name with one: every tool has a `_`. */
export const CapabilityToolkit = Schema.Literals([
  "attachments",
  "browser",
  "devices",
  "environment",
  "feedback",
  "html",
  "issues",
  "messages",
  /** Threads, delegated and scheduled tasks, projects, linked environments and workflows. */
  "orchestration",
  "pull-requests",
  "theme",
  "widgets",
  "worktrees",
]);
export type CapabilityToolkit = typeof CapabilityToolkit.Type;

const CAPABILITY_PROFILE_MAX_NAMES = 32;
const CapabilityNames = Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).check(
  Schema.isMaxLength(CAPABILITY_PROFILE_MAX_NAMES),
);

const ProfileFields = Schema.Struct({
  preset: Schema.optional(CapabilityPreset),
  /** T3 tools or toolkits to add to the preset, or without one the only ones allowed. */
  allow: Schema.optional(CapabilityNames),
  /** T3 tools or toolkits to refuse. Beats `allow`. */
  deny: Schema.optional(CapabilityNames),
  /** T3 tools open files only inside the thread's worktree or project folder. */
  paths: Schema.optional(Schema.Literal("workspace")),
});

/**
 * Which T3 MCP tools an agent may use. It limits those tools only: the agent's shell, its native
 * tools, and other MCP servers are out of its reach, so it is not a sandbox.
 */
export const CapabilityProfile = Schema.flip(ProfileFields)
  .check(
    // Flipped, so it sees the keys decoding drops: a misspelt one would leave a limit out unnoticed.
    Schema.makeFilter((encoded) => {
      const unknown = Object.keys(encoded).filter(
        (key) => !Object.hasOwn(ProfileFields.fields, key),
      );
      return unknown.length === 0
        ? undefined
        : `A T3 tool profile has no ${unknown.join(", ")}, only ${Object.keys(ProfileFields.fields).join(", ")}.`;
    }),
  )
  .pipe(Schema.flip);
export type CapabilityProfile = typeof CapabilityProfile.Type;

export const RequestedCapabilityProfile = CapabilityProfile.annotate({
  description:
    "Omit unless the user asks to limit its T3 tools. Narrows yours, never widens. reviewer reads and reports; implementer adds threads, browser and devices; deployer adds PRs, CI and issues. allow/deny name T3 tools or toolkits. Shell and native tools stay unlimited: not a sandbox.",
});

/** What an unreadable profile decodes to: it allows nothing, so a limit is never lost to a bad value. */
export const UNREADABLE_CAPABILITY_PROFILE: CapabilityProfile = { allow: [] };

// Encoded as `Unknown`: a parent with a decoding default checks the encoded side first, and a bad
// value would then fail all of it, such as the whole settings file.
export const StoredCapabilityProfile = Schema.Unknown.pipe(
  Schema.decodeTo(CapabilityProfile),
  Schema.catchDecoding(() => Effect.succeedSome(UNREADABLE_CAPABILITY_PROFILE)),
);

/** A thread inherits every profile above it, and a tool needs all of them to allow it. */
export const CAPABILITY_PROFILES_MAX = 8;
export const CapabilityProfiles = Schema.Array(CapabilityProfile).check(
  Schema.isMaxLength(CAPABILITY_PROFILES_MAX),
);
export type CapabilityProfiles = typeof CapabilityProfiles.Type;

export const StoredCapabilityProfiles = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.Array(StoredCapabilityProfile)),
  Schema.catchDecoding(() => Effect.succeedSome([UNREADABLE_CAPABILITY_PROFILE])),
);
