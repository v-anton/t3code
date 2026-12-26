import {
  CapabilityPreset,
  type CapabilityProfile,
  type CapabilityProfiles,
} from "@t3tools/contracts/capabilityProfile";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { type M, mSource, msg, type Msg } from "gt-i18n";

/** `custom` stands for every limit the other choices cannot express. */
export type CapabilityProfileChoice = "none" | CapabilityPreset | "custom";

export interface CapabilityProfileOption {
  readonly id: CapabilityProfileChoice;
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  /** Shown while it is current, and cannot be picked. */
  readonly disabled: boolean;
}

export const T3_TOOLS_LABEL = msg("T3 tools");

export const T3_TOOLS_HELP = msg(
  "Limits T3 Code's own tools only. It does not limit the agent's shell or its other tools, and permissions stay as they are.",
);

const PRESETS: Readonly<
  Record<CapabilityPreset, { readonly label: string | Msg; readonly description: string }>
> = {
  off: {
    label: msg({ context: "limit on an agent's T3 tools" })`Off`,
    description: msg(
      "The agent gets none of T3 Code's tools and is told nothing about them. Your own MCP servers and skills still work.",
    ),
  },
  reviewer: {
    label: msg({ context: "limit on an agent's T3 tools" })`Reviewer`,
    description: msg(
      "Reads and reports. Cannot start or steer other threads, use the browser, or change pull requests.",
    ),
  },
  implementer: {
    label: msg({ context: "limit on an agent's T3 tools" })`Implementer`,
    description: msg("Also starts and steers threads, and uses the browser and devices."),
  },
  deployer: {
    label: msg({ context: "limit on an agent's T3 tools" })`Deployer`,
    description: msg("Also changes pull requests, CI and issues."),
  },
};

const PROVIDER_OFF_DESCRIPTION = msg(
  "Agents get none of T3 Code's tools and are told nothing about them. They cannot start other agents, link pull requests, use the browser or devices, schedule tasks or return typed workflow results. Your own MCP servers and skills still work, but a server you signed in to through T3 Code needs a sign-in of its own.",
);

type T3ToolsConfig = Pick<ServerConfig, "environment" | "managedPolicy">;

/** Older servers would drop the limit, so the controls show only where the server applies it. */
const supportsCapabilityProfiles = (config: T3ToolsConfig): boolean =>
  config.environment.capabilities.mcpCapabilityProfileHeader === true;

export function capabilityProfileChoice(
  profiles: ReadonlyArray<CapabilityProfile> | undefined,
): CapabilityProfileChoice {
  const [profile, ...others] = profiles ?? [];
  if (profile === undefined) return "none";
  const { preset, ...rest } = profile;
  return preset !== undefined &&
    others.length === 0 &&
    Object.values(rest).every((value) => value === undefined)
    ? preset
    : "custom";
}

const isCapabilityPreset = Schema.is(CapabilityPreset);

/** What picking an option saves. Undefined for `custom`, which cannot be picked. */
export function capabilityProfilesForChoice(id: string): CapabilityProfiles | undefined {
  if (id === "none") return [];
  return isCapabilityPreset(id) ? [{ preset: id }] : undefined;
}

function capabilityProfileOptions(
  config: T3ToolsConfig,
  profiles: ReadonlyArray<CapabilityProfile> | undefined,
  level: "thread" | "provider",
  resolve: M,
): ReadonlyArray<CapabilityProfileOption> {
  const current = capabilityProfileChoice(profiles);
  // A server that does not know `off` would store a limit that says something else.
  const presets = CapabilityPreset.literals.filter(
    (id) =>
      id !== "off" || current === "off" || config.environment.capabilities.t3ToolsOff === true,
  );
  return [
    {
      id: "none",
      label:
        level === "thread" ? resolve(msg("No limit on this thread")) : resolve(msg("No limit")),
      selected: current === "none",
      disabled: false,
    },
    ...presets.map((id) => ({
      id,
      label: resolve(PRESETS[id].label),
      description: resolve(
        id === "off" && level === "provider" ? PROVIDER_OFF_DESCRIPTION : PRESETS[id].description,
      ),
      selected: current === id,
      disabled: false,
    })),
    ...(current === "custom"
      ? [
          {
            id: current,
            label: resolve(msg({ context: "limit on an agent's T3 tools" })`Custom`),
            selected: true,
            disabled: true,
          },
        ]
      : []),
  ];
}

/**
 * The limit on one thread. Null where the server cannot apply one. With T3 tools off for the whole
 * provider or by an administrator, the thread cannot turn them on, so it shows only that and why.
 */
export function threadCapabilityProfileOptions(
  config: (T3ToolsConfig & Pick<ServerConfig, "settings">) | null | undefined,
  thread: {
    readonly capabilityProfiles?: ReadonlyArray<CapabilityProfile> | undefined;
    readonly providerInstanceId: ProviderInstanceId | undefined;
  },
  resolve: M = mSource,
): ReadonlyArray<CapabilityProfileOption> | null {
  if (!config || !supportsCapabilityProfiles(config)) return null;
  const policy = config.managedPolicy;
  const provider =
    thread.providerInstanceId === undefined
      ? undefined
      : config.settings.providerInstances[thread.providerInstanceId];
  const turnedOffBy =
    policy?.limits?.capabilityProfile?.preset === "off"
      ? msg`Turned off by ${{ organization: policy.organization }}`
      : provider?.capabilityProfile?.preset === "off"
        ? msg("Turned off for this provider in Settings → Providers")
        : undefined;
  if (turnedOffBy === undefined) {
    return capabilityProfileOptions(config, thread.capabilityProfiles, "thread", resolve);
  }
  return [
    {
      id: "off",
      label: resolve(PRESETS.off.label),
      description: resolve(turnedOffBy),
      selected: true,
      disabled: true,
    },
  ];
}

/** An administrator's limit applies with the user's own, so no choice lifts it. */
function managedCapabilityProfileNote(
  policy: ManagedPolicySummary | undefined,
  resolve: M,
): string | undefined {
  const profile = policy?.limits?.capabilityProfile;
  if (policy === undefined || profile === undefined) return undefined;
  const { organization } = policy;
  const choice = capabilityProfileChoice([profile]);
  if (profile.preset === "off") {
    return resolve(msg`${{ organization }} turned T3 tools off here, whatever you choose.`);
  }
  return choice === "none" || choice === "custom"
    ? resolve(msg`${{ organization }} also limits T3 tools here, whatever you choose.`)
    : resolve(
        msg`${{ organization }} limits T3 tools here to ${{ limit: resolve(PRESETS[choice].label) }}, whatever you choose.`,
      );
}

/** The limit on every thread of a provider instance. Null where the server cannot apply one. */
export function providerCapabilityProfileSetting(
  config: T3ToolsConfig | null | undefined,
  instance: ProviderInstanceConfig,
  resolve: M = mSource,
) {
  if (!config || !supportsCapabilityProfiles(config)) return null;
  const { capabilityProfile } = instance;
  return {
    options: capabilityProfileOptions(
      config,
      capabilityProfile === undefined ? [] : [capabilityProfile],
      "provider",
      resolve,
    ),
    managedNote: managedCapabilityProfileNote(config.managedPolicy, resolve),
  };
}

/** Saves a picked option on the instance. `none` drops the key, and `custom` changes nothing. */
export function withProviderCapabilityProfile(
  instance: ProviderInstanceConfig,
  id: string,
): ProviderInstanceConfig {
  const profiles = capabilityProfilesForChoice(id);
  if (profiles === undefined) return instance;
  const { capabilityProfile: _omit, ...rest } = instance;
  const [capabilityProfile] = profiles;
  return capabilityProfile === undefined ? rest : { ...rest, capabilityProfile };
}
