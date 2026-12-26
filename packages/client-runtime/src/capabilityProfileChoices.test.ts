import type { CapabilityProfile } from "@t3tools/contracts/capabilityProfile";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  capabilityProfileChoice,
  type CapabilityProfileChoice,
  capabilityProfilesForChoice,
  providerCapabilityProfileSetting,
  threadCapabilityProfileOptions,
  withProviderCapabilityProfile,
} from "./capabilityProfileChoices.ts";

const CASES: ReadonlyArray<
  readonly [ReadonlyArray<CapabilityProfile> | undefined, CapabilityProfileChoice]
> = [
  [undefined, "none"],
  [[], "none"],
  [[{ preset: "reviewer" }], "reviewer"],
  [[{ preset: "deployer", deny: undefined }], "deployer"],
  [[{ preset: "off" }], "off"],
  [[{ preset: "reviewer", allow: ["browser"] }], "custom"],
  [[{ preset: "reviewer", paths: "workspace" }], "custom"],
  [[{ preset: "reviewer" }, { preset: "implementer" }], "custom"],
  // What a limit this client cannot read decodes to.
  [[{ allow: [] }], "custom"],
  [[{}], "custom"],
];

const codex = ProviderInstanceId.make("codex");
const provider = (capabilityProfile?: CapabilityProfile): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make("codex"),
  ...(capabilityProfile ? { capabilityProfile } : {}),
});
const configWith = (input: {
  readonly t3ToolsOff?: boolean;
  readonly provider?: CapabilityProfile;
  readonly organization?: CapabilityProfile;
}) =>
  ({
    environment: {
      capabilities: {
        mcpCapabilityProfileHeader: true,
        ...(input.t3ToolsOff === false ? {} : { t3ToolsOff: true }),
      },
    },
    settings: { providerInstances: { [codex]: provider(input.provider) } },
    ...(input.organization
      ? {
          managedPolicy: {
            organization: "Example Corp",
            limits: { capabilityProfile: input.organization },
          },
        }
      : {}),
  }) as unknown as ServerConfig;
const threadOptions = (
  capabilityProfiles: ReadonlyArray<CapabilityProfile> | undefined,
  config = configWith({}),
) =>
  threadCapabilityProfileOptions(config, { capabilityProfiles, providerInstanceId: codex }) ?? [];

describe("T3 tool limits", () => {
  it.each(CASES)("reads %j as %s and never as a different limit", (profiles, choice) => {
    expect(capabilityProfileChoice(profiles)).toBe(choice);
    const options = threadOptions(profiles);
    expect(options.filter((option) => option.selected).map((option) => option.id)).toEqual([
      choice,
    ]);
  });

  it("saves every option it offers as that option, and does not offer custom", () => {
    const [custom, ...pickable] = threadOptions([{ deny: ["browser"] }])
      .toReversed()
      .map(({ id, disabled }) => ({ id, disabled }));
    expect(custom).toEqual({ id: "custom", disabled: true });
    expect(capabilityProfilesForChoice("custom")).toBeUndefined();
    for (const { id, disabled } of pickable) {
      expect(disabled).toBe(false);
      expect(capabilityProfileChoice(capabilityProfilesForChoice(id))).toBe(id);
    }
  });

  it("offers Off only where the server knows it, and always shows one that is set", () => {
    const old = configWith({ t3ToolsOff: false });
    const ids = (options: ReadonlyArray<{ readonly id: string }> | undefined) =>
      options?.map(({ id }) => id);
    expect(ids(threadOptions([]))).toContain("off");
    expect(ids(threadOptions([], old))).not.toContain("off");
    expect(ids(providerCapabilityProfileSetting(old, provider())?.options)).not.toContain("off");
    expect(threadOptions([{ preset: "off" }], old).find(({ selected }) => selected)?.id).toBe(
      "off",
    );
  });

  it.each([
    [{ provider: { preset: "off" } }, "Turned off for this provider in Settings → Providers"],
    [
      { provider: { preset: "off" }, organization: { preset: "off" } },
      "Turned off by Example Corp",
    ],
  ] as const)("shows what turned T3 tools off above the thread for %j", (limits, description) => {
    expect(threadOptions([{ preset: "reviewer" }], configWith(limits))).toEqual([
      { id: "off", label: "Off", description, selected: true, disabled: true },
    ]);
  });

  it("clears a provider's limit by dropping the key and keeps the rest of the instance", () => {
    const instance: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make("codex"),
      accentColor: "#2563eb",
      capabilityProfile: { deny: ["browser"] },
    };
    expect(withProviderCapabilityProfile(instance, "custom")).toEqual(instance);
    expect(withProviderCapabilityProfile(instance, "reviewer")).toEqual({
      ...instance,
      capabilityProfile: { preset: "reviewer" },
    });
    expect(Object.keys(withProviderCapabilityProfile(instance, "none"))).toEqual([
      "driver",
      "accentColor",
    ]);
  });
});
