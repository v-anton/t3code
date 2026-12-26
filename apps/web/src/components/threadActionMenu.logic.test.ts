import { describe, expect, it } from "vite-plus/test";

import { threadCapabilityProfileOptions } from "@t3tools/client-runtime/capability-profile-choices";
import type { CapabilityProfile } from "@t3tools/contracts/capabilityProfile";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("shows the current T3 tools limit, and one with no preset as custom that cannot be picked", () => {
    const t3Tools = (
      profiles: ReadonlyArray<CapabilityProfile>,
      state: Partial<ThreadActionMenuState> = {},
      providerInstances: Record<string, unknown> = {},
    ) =>
      buildThreadActionMenuItems({
        ...baseState,
        t3Tools: threadCapabilityProfileOptions(
          {
            environment: { capabilities: { mcpCapabilityProfileHeader: true, t3ToolsOff: true } },
            settings: { providerInstances },
          } as unknown as ServerConfig,
          { capabilityProfiles: profiles, providerInstanceId: ProviderInstanceId.make("codex") },
        ),
        ...state,
      }).find((item) => item.id === "t3-tools");
    const states = (item: ContextMenuItem | undefined) =>
      item?.children?.map((child) => [child.id, child.checked, child.disabled === true]);

    expect(t3Tools([], { t3Tools: null })).toBeUndefined();
    const reviewer = t3Tools([{ preset: "reviewer" }]);
    expect(reviewer?.detail).toBe("Reviewer");
    expect(states(reviewer)).toEqual([
      ["t3-tools:none", false, false],
      ["t3-tools:off", false, false],
      ["t3-tools:reviewer", true, false],
      ["t3-tools:implementer", false, false],
      ["t3-tools:deployer", false, false],
    ]);
    const inherited = t3Tools([{ preset: "reviewer" }, { deny: ["browser"] }]);
    expect(inherited?.detail).toBe("Custom");
    expect(states(inherited)?.filter(([, checked]) => checked)).toEqual([
      ["t3-tools:custom", true, true],
    ]);
    const byProvider = t3Tools([], {}, { codex: { capabilityProfile: { preset: "off" } } });
    expect(byProvider?.detail).toBe("Off");
    expect(byProvider?.children).toMatchObject([
      {
        id: "t3-tools:off",
        detail: "Turned off for this provider in Settings → Providers",
        disabled: true,
      },
    ]);
    const readOnly = t3Tools([], { canOperate: false });
    expect(readOnly?.disabled).toBe(true);
    expect(states(readOnly)?.every(([, , disabled]) => disabled)).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });
});
