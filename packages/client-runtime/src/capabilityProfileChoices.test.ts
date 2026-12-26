import type { CapabilityProfile } from "@t3tools/contracts/capabilityProfile";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  capabilityProfileChoice,
  type CapabilityProfileChoice,
  capabilityProfileOptions,
  capabilityProfilesForChoice,
  withProviderCapabilityProfile,
} from "./capabilityProfileChoices.ts";

const CASES: ReadonlyArray<
  readonly [ReadonlyArray<CapabilityProfile> | undefined, CapabilityProfileChoice]
> = [
  [undefined, "none"],
  [[], "none"],
  [[{ preset: "reviewer" }], "reviewer"],
  [[{ preset: "deployer", deny: undefined }], "deployer"],
  [[{ preset: "reviewer", allow: ["browser"] }], "custom"],
  [[{ preset: "reviewer", paths: "workspace" }], "custom"],
  [[{ preset: "reviewer" }, { preset: "implementer" }], "custom"],
  // What a limit this client cannot read decodes to.
  [[{ allow: [] }], "custom"],
  [[{}], "custom"],
];

describe("T3 tool limits", () => {
  it.each(CASES)("reads %j as %s and never as a different limit", (profiles, choice) => {
    expect(capabilityProfileChoice(profiles)).toBe(choice);
    const options = capabilityProfileOptions(profiles, "thread");
    expect(options.filter((option) => option.selected).map((option) => option.id)).toEqual([
      choice,
    ]);
  });

  it("saves every option it offers as that option, and does not offer custom", () => {
    const [custom, ...pickable] = capabilityProfileOptions([{ deny: ["browser"] }], "provider")
      .toReversed()
      .map(({ id, disabled }) => ({ id, disabled }));
    expect(custom).toEqual({ id: "custom", disabled: true });
    expect(capabilityProfilesForChoice("custom")).toBeUndefined();
    for (const { id, disabled } of pickable) {
      expect(disabled).toBe(false);
      expect(capabilityProfileChoice(capabilityProfilesForChoice(id))).toBe(id);
    }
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
