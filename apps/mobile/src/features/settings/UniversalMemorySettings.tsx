import { useAtomValue } from "@effect/atom-react";
import { NATIVE_MEMORY_MODE_LABELS } from "@t3tools/client-runtime/memory-copy";
import { parseMemoryDailyLimit } from "@t3tools/client-runtime/memory-form";
import {
  isMemoryUsedOnEnvironment,
  nativeMemoryAgents,
} from "@t3tools/client-runtime/state/memory";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { MAX_MEMORY_DAILY_EXTRACT_CAP, type NativeMemoryMode } from "@t3tools/contracts/memory";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentsWithScope } from "../../state/session";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const NATIVE_MODES = ["bridge", "coexist", "t3-authoritative"] as const;
const FOLLOW_DEFAULT = "default";

type SaveMemorySettings = (
  target: ScopedMobileSettingsTarget,
  memory: NonNullable<ServerSettingsPatch["memory"]>,
) => void;

/**
 * The Labs switch for memory, per environment or for the selected project's checkouts. What else
 * there is to set belongs to an environment and shows while memory is on there.
 */
export function UniversalMemorySettings() {
  const gt = useGT();
  const m = useMessages();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const projectSelected = selectedProjectKey !== null;
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (project?.members.map((member) => member.project) ?? []) : null,
  );
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const canWrite = (target: ScopedMobileSettingsTarget) =>
    writable.has(target.environment.environmentId);
  const writeSettings = useSettingsWriter();
  const [clearing, setClearing] = useState(false);
  if (targets.length === 0) return null;

  const save: SaveMemorySettings = (target, memory) =>
    void writeSettings(
      [target],
      planMobileScopedSettingsPatch([target], projectSelected, { memory }),
    );
  const followEnvironment = () => {
    setClearing(true);
    void writeSettings(targets, planMobileScopedSettingsClear(targets, ["memoryEnabled"])).finally(
      () => setClearing(false),
    );
  };
  return (
    <>
      {projectSelected ? (
        <SettingsProjectOverridesSection
          projectLabel={project?.label ?? gt`Unavailable project`}
          hasOverrides={targets.some((target) => target.sources.memoryEnabled === "project")}
          pending={clearing}
          disabled={!targets.every(canWrite)}
          onClear={followEnvironment}
        />
      ) : null}
      <View className="gap-3">
        <SettingsSection title={gt`Beta: ${{ feature: gt`Universal memory` }}`}>
          {targets.map((target) => {
            const managed = managedSettingReason([target], ["memory.enabled"], m);
            return (
              <SettingsSwitchRow
                key={`${target.environment.environmentId}:${target.projectId}`}
                icon="brain"
                label={target.environment.label}
                {...(managed === undefined ? {} : { subtitle: managed })}
                value={target.settings.memory.enabled}
                disabled={managed !== undefined || !canWrite(target)}
                onValueChange={(enabled) => save(target, { enabled })}
              />
            );
          })}
          {targets.some(({ environment }) =>
            isMemoryUsedOnEnvironment(environment.serverConfig),
          ) ? (
            <SettingsRow
              icon="text.alignleft"
              label={gt`Open Memory Manager`}
              target="SettingsMemory"
            />
          ) : null}
        </SettingsSection>
        <Text className="px-2 text-sm text-foreground-muted">
          {gt`Every agent shares one memory of your preferences, decisions and project facts, kept on the machine it runs on. Off by default, and each project can choose for itself.`}
        </Text>
      </View>
      {projectSelected
        ? null
        : targets
            .filter((target) => target.settings.memory.enabled)
            .map((target) => (
              <EnvironmentMemorySection
                key={target.environment.environmentId}
                target={target}
                canWrite={canWrite(target)}
                onSave={save}
              />
            ))}
    </>
  );
}

function EnvironmentMemorySection({
  target,
  canWrite,
  onSave,
}: {
  readonly target: ScopedMobileSettingsTarget;
  readonly canWrite: boolean;
  readonly onSave: SaveMemorySettings;
}) {
  const gt = useGT();
  const m = useMessages();
  const { memory } = target.settings;
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom).get(
    target.environment.environmentId,
  );
  const managed = (field: string) => managedSettingReason([target], [`memory.${field}`], m);
  const locked = (field: string) => !canWrite || managed(field) !== undefined;
  const editDailyLimit = () =>
    void Dialog.prompt({
      title: gt`Daily auto-capture limit`,
      message: gt`The most background model calls memory makes in a day.`,
      initialValue: String(memory.dailyExtractCap),
      confirmText: gt`Save`,
      onConfirm: (text) => {
        const dailyExtractCap = parseMemoryDailyLimit(text);
        if (dailyExtractCap === null) {
          Dialog.alert(
            gt`Daily auto-capture limit`,
            gt`Enter a whole number from 0 to ${{ max: MAX_MEMORY_DAILY_EXTRACT_CAP }}.`,
          );
        } else if (dailyExtractCap !== memory.dailyExtractCap) {
          onSave(target, { dailyExtractCap });
        }
      },
    });
  return (
    <SettingsSection
      title={gt`Memory on ${{ environment: target.environment.label }}`}
      footer={gt`Claude and Copilot also keep a memory of their own. Bridge saves what Copilot learns in T3 Code instead; Claude keeps its own. Keep separate changes neither. Turn off stops both.`}
    >
      <SettingsSwitchRow
        label={gt`Auto-capture from finished threads`}
        subtitle={
          managed("autoExtractEnabled") ??
          gt`When a thread finishes, a background model call saves what is worth remembering. New memories wait for your review in the Memory Manager.`
        }
        value={memory.autoExtractEnabled}
        disabled={locked("autoExtractEnabled")}
        onValueChange={(autoExtractEnabled) => onSave(target, { autoExtractEnabled })}
      />
      {memory.autoExtractEnabled ? (
        <ListRow
          label={gt`Daily auto-capture limit`}
          description={managed("dailyExtractCap")}
          detail={`${memory.dailyExtractCap}`}
          disabled={locked("dailyExtractCap")}
          onPress={editDailyLimit}
        />
      ) : null}
      <SettingsSwitchRow
        label={gt`Export read-only Markdown`}
        subtitle={
          managed("markdownExportEnabled") ??
          gt`Keep a Markdown copy of each project's memories in the memory folder of this server's T3 home. Changes to the copy are overwritten.`
        }
        value={memory.markdownExportEnabled}
        disabled={locked("markdownExportEnabled")}
        onValueChange={(markdownExportEnabled) => onSave(target, { markdownExportEnabled })}
      />
      <NativeModeRow
        label={gt`Agents' own memory`}
        mode={memory.nativeMode}
        locked={locked("nativeMode")}
        onChange={(nativeMode) => {
          if (nativeMode !== null) onSave(target, { nativeMode });
        }}
      />
      {nativeMemoryAgents(providers ?? []).map(({ instanceId, name }) => (
        <NativeModeRow
          key={instanceId}
          label={gt`${{ agent: name }}'s own memory`}
          mode={memory.providerNativeModes[instanceId] ?? null}
          followsDefault
          locked={locked(`providerNativeModes.${instanceId}`)}
          onChange={(mode) => onSave(target, { providerNativeModes: { [instanceId]: mode } })}
        />
      ))}
    </SettingsSection>
  );
}

function NativeModeRow({
  label,
  mode,
  followsDefault = false,
  locked,
  onChange,
}: {
  readonly label: string;
  /** Null while the agent follows the environment's mode. */
  readonly mode: NativeMemoryMode | null;
  readonly followsDefault?: boolean;
  readonly locked: boolean;
  readonly onChange: (mode: NativeMemoryMode | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const choices = [
    ...(followsDefault ? [{ id: FOLLOW_DEFAULT, title: gt`Inherit default` }] : []),
    ...NATIVE_MODES.map((id) => ({ id, title: m(NATIVE_MEMORY_MODE_LABELS[id]) })),
  ];
  const selected = mode ?? FOLLOW_DEFAULT;
  return (
    <SettingsSelectRow
      label={label}
      value={choices.find(({ id }) => id === selected)?.title ?? ""}
      actions={
        locked
          ? []
          : choices.map((choice) => ({
              ...choice,
              state: choice.id === selected ? ("on" as const) : undefined,
            }))
      }
      onSelect={(id) => onChange(NATIVE_MODES.find((candidate) => candidate === id) ?? null)}
    />
  );
}
