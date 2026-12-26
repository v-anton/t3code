import {
  CapabilityPreset,
  type CapabilityProfile,
  type CapabilityProfiles,
} from "@t3tools/contracts/capabilityProfile";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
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

/** Older servers would drop the limit, so the controls show only where the server applies it. */
export const supportsCapabilityProfiles = (
  config: Pick<ServerConfig, "environment"> | null | undefined,
): boolean => config?.environment.capabilities.mcpCapabilityProfileHeader === true;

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

export function capabilityProfileOptions(
  profiles: ReadonlyArray<CapabilityProfile> | undefined,
  level: "thread" | "provider",
  resolve: M = mSource,
): ReadonlyArray<CapabilityProfileOption> {
  const current = capabilityProfileChoice(profiles);
  return [
    {
      id: "none",
      label:
        level === "thread" ? resolve(msg("No limit on this thread")) : resolve(msg("No limit")),
      selected: current === "none",
      disabled: false,
    },
    ...CapabilityPreset.literals.map((id) => ({
      id,
      label: resolve(PRESETS[id].label),
      description: resolve(PRESETS[id].description),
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

/** An administrator's limit applies with the user's own, so no choice lifts it. */
function managedCapabilityProfileNote(
  policy: ManagedPolicySummary | undefined,
  resolve: M,
): string | undefined {
  const profile = policy?.limits?.capabilityProfile;
  if (policy === undefined || profile === undefined) return undefined;
  const { organization } = policy;
  const choice = capabilityProfileChoice([profile]);
  return choice === "none" || choice === "custom"
    ? resolve(msg`${{ organization }} also limits T3 tools here, whatever you choose.`)
    : resolve(
        msg`${{ organization }} limits T3 tools here to ${{ limit: resolve(PRESETS[choice].label) }}, whatever you choose.`,
      );
}

/** The limit on every thread of a provider instance. Null where the server cannot apply one. */
export function providerCapabilityProfileSetting(
  config: Pick<ServerConfig, "environment" | "managedPolicy"> | null | undefined,
  instance: ProviderInstanceConfig,
  resolve: M = mSource,
) {
  if (!supportsCapabilityProfiles(config)) return null;
  const { capabilityProfile } = instance;
  return {
    options: capabilityProfileOptions(
      capabilityProfile === undefined ? [] : [capabilityProfile],
      "provider",
      resolve,
    ),
    managedNote: managedCapabilityProfileNote(config?.managedPolicy, resolve),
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
