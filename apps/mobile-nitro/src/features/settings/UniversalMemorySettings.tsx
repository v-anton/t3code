import { useAtomValue } from "@effect/atom-react";
import { NATIVE_MEMORY_MODE_LABELS } from "@t3tools/client-runtime/memory-copy";
import { parseMemoryDailyLimit } from "@t3tools/client-runtime/memory-form";
import {
  isMemoryUsedOnEnvironment,
  nativeMemoryAgents,
} from "@t3tools/client-runtime/state/memory";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MAX_MEMORY_DAILY_EXTRACT_CAP, type NativeMemoryMode } from "@t3tools/contracts/memory";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { reportFailure } from "../../lib/failures.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, prompt } from "../../ui/uikit.ts";
import { ChoiceRow, ToggleRow, ValueRow } from "./controls.tsx";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./scopedServerSettings.ts";

const NATIVE_MODES: ReadonlyArray<NativeMemoryMode> = ["bridge", "coexist", "t3-authoritative"];
const FOLLOW_DEFAULT = "default";

/**
 * apps/mobile's Labs switch for memory, per environment or for the selected project's checkouts.
 * What else there is to set belongs to an environment and shows while memory is on there.
 */
export function UniversalMemorySettings() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsScopeFilter();
  const projectSelected = selectedProjectKey !== null;
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (project?.members.map((member) => member.project) ?? []) : null,
  );
  if (targets.length === 0) return null;
  return (
    <>
      {projectSelected ? (
        <ProjectMemorySource
          label={project?.label ?? m(msg("Unavailable project"))}
          targets={targets}
        />
      ) : null}
      <GroupedSection
        title={m(msg`Beta: ${{ feature: m(msg("Universal memory")) }}`)}
        footer={m(
          msg(
            "Every agent shares one memory of your preferences, decisions and project facts, kept on the machine it runs on. Off by default, and each project can choose for itself.",
          ),
        )}
      >
        {targets.map((target) => (
          <MemorySwitchRow
            key={`${target.environment.environmentId}:${target.projectId}`}
            target={target}
          />
        ))}
        {targets.some(({ environment }) => isMemoryUsedOnEnvironment(environment.serverConfig)) ? (
          <GroupedRow
            icon="brain"
            title={m(msg("Open Memory Manager"))}
            chevron
            onPress={() => navigation.push("Memory")}
          />
        ) : null}
      </GroupedSection>
      {projectSelected
        ? null
        : targets
            .filter((target) => target.settings.memory.enabled)
            .map((target) => (
              <EnvironmentMemorySections key={target.environment.environmentId} target={target} />
            ))}
    </>
  );
}

async function writeSettings(
  title: string,
  writes: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
) {
  const results = await Promise.all(
    writes.map(({ environmentId, patch }) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        { reportFailure: false },
      ),
    ),
  );
  const failed = results.find((result) => result._tag === "Failure");
  if (failed !== undefined) reportFailure(title, failed);
}

/** Saves to the target's project, or to its environment without one. */
function useSaveMemory(target: ScopedMobileSettingsTarget) {
  const m = useMessages();
  return (memory: NonNullable<ServerSettingsPatch["memory"]>) =>
    void writeSettings(
      m(msg("Could not save settings")),
      planMobileScopedSettingsPatch([target], target.projectId !== null, { memory }),
    );
}

/** Names the project whose own switch shows, and puts it back on its environment's value. */
function ProjectMemorySource(props: {
  readonly label: string;
  readonly targets: ReadonlyArray<ScopedMobileSettingsTarget>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [clearing, setClearing] = useState(false);
  const overridden = props.targets.filter((target) => target.sources.memoryEnabled === "project");
  const followEnvironment = async () => {
    setClearing(true);
    await writeSettings(
      m(msg("Could not save settings")),
      planMobileScopedSettingsClear(overridden, ["memoryEnabled"]),
    );
    setClearing(false);
  };
  return (
    <GroupedSection title={m(msg("Project"))}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 52,
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <Text fontSize={16} color={theme.foreground} numberOfLines={2} layout={{ flex: 1 }}>
          {props.label}
        </Text>
        {overridden.length > 0 ? (
          <Button
            label={m(msg("Use defaults"))}
            tone="text"
            disabled={
              clearing ||
              !overridden.every(({ environment }) =>
                readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope),
              )
            }
            onPress={() => void followEnvironment()}
          />
        ) : null}
      </View>
    </GroupedSection>
  );
}

function MemorySwitchRow({ target }: { readonly target: ScopedMobileSettingsTarget }) {
  const m = useMessages();
  const writable = useEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope);
  const managed = managedSettingReason([target], ["memory.enabled"], m);
  const save = useSaveMemory(target);
  return (
    <ToggleRow
      title={target.environment.label}
      {...(managed === undefined ? {} : { description: managed })}
      value={target.settings.memory.enabled}
      disabled={managed !== undefined || !writable}
      onChange={(enabled) => save({ enabled })}
    />
  );
}

function EnvironmentMemorySections({ target }: { readonly target: ScopedMobileSettingsTarget }) {
  const m = useMessages();
  const { memory } = target.settings;
  const { environmentId } = target.environment;
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const save = useSaveMemory(target);
  const managed = (field: string) => managedSettingReason([target], [`memory.${field}`], m);
  const locked = (field: string) => !writable || managed(field) !== undefined;
  const limitManaged = managed("dailyExtractCap");
  const editDailyLimit = async () => {
    const title = m(msg("Daily auto-capture limit"));
    const text = await prompt({
      title,
      message: m(msg("The most background model calls memory makes in a day.")),
      initialValue: String(memory.dailyExtractCap),
      confirmText: m(msg("Save")),
    });
    if (text === undefined) return;
    const dailyExtractCap = parseMemoryDailyLimit(text);
    if (dailyExtractCap === null) {
      alert(
        title,
        m(msg`Enter a whole number from 0 to ${{ max: MAX_MEMORY_DAILY_EXTRACT_CAP }}.`),
      );
    } else if (dailyExtractCap !== memory.dailyExtractCap) {
      save({ dailyExtractCap });
    }
  };
  return (
    <>
      <GroupedSection
        title={m(msg`Memory on ${{ environment: target.environment.label }}`)}
        {...(limitManaged === undefined ? {} : { footer: limitManaged })}
      >
        <ToggleRow
          title={m(msg("Auto-capture from finished threads"))}
          description={
            managed("autoExtractEnabled") ??
            m(
              msg(
                "When a thread finishes, a background model call saves what is worth remembering. New memories wait for your review in the Memory Manager.",
              ),
            )
          }
          value={memory.autoExtractEnabled}
          disabled={locked("autoExtractEnabled")}
          onChange={(autoExtractEnabled) => save({ autoExtractEnabled })}
        />
        {memory.autoExtractEnabled ? (
          <ValueRow
            label={m(msg("Daily auto-capture limit"))}
            value={`${memory.dailyExtractCap}`}
            chevron="right"
            disabled={locked("dailyExtractCap")}
            onPress={() => void editDailyLimit()}
          />
        ) : null}
        <ToggleRow
          title={m(msg("Export read-only Markdown"))}
          description={
            managed("markdownExportEnabled") ??
            m(
              msg(
                "Keep a Markdown copy of each project's memories in the memory folder of this server's T3 home. Changes to the copy are overwritten.",
              ),
            )
          }
          value={memory.markdownExportEnabled}
          disabled={locked("markdownExportEnabled")}
          onChange={(markdownExportEnabled) => save({ markdownExportEnabled })}
        />
      </GroupedSection>
      <GroupedSection
        title={m(msg("Agents' own memory"))}
        footer={
          managed("nativeMode") ??
          m(
            msg(
              "Claude and Copilot also keep a memory of their own. Bridge saves what Copilot learns in T3 Code instead; Claude keeps its own. Keep separate changes neither. Turn off stops both.",
            ),
          )
        }
      >
        {NATIVE_MODES.map((mode) => (
          <ChoiceRow
            key={mode}
            title={m(NATIVE_MEMORY_MODE_LABELS[mode])}
            selected={mode === memory.nativeMode}
            disabled={locked("nativeMode")}
            onPress={() => save({ nativeMode: mode })}
          />
        ))}
        {nativeMemoryAgents(providers ?? []).map(({ instanceId, name }) => (
          <AgentModeRow
            key={instanceId}
            agent={name}
            mode={memory.providerNativeModes[instanceId] ?? null}
            disabled={locked(`providerNativeModes.${instanceId}`)}
            onChange={(mode) => save({ providerNativeModes: { [instanceId]: mode } })}
          />
        ))}
      </GroupedSection>
    </>
  );
}

function AgentModeRow(props: {
  readonly agent: string;
  /** Null while the agent follows the environment's mode. */
  readonly mode: NativeMemoryMode | null;
  readonly disabled: boolean;
  readonly onChange: (mode: NativeMemoryMode | null) => void;
}) {
  const m = useMessages();
  const selected = props.mode ?? FOLLOW_DEFAULT;
  const choices = [
    { id: FOLLOW_DEFAULT, title: m(msg("Inherit default")) },
    ...NATIVE_MODES.map((id) => ({ id, title: m(NATIVE_MEMORY_MODE_LABELS[id]) })),
  ];
  return (
    <ValueRow
      label={props.agent}
      value={choices.find(({ id }) => id === selected)?.title ?? ""}
      chevron="down"
      disabled={props.disabled}
      menu={
        <MenuOverlay
          accessibilityTitle={m(msg`${{ agent: props.agent }}'s own memory`)}
          items={choices.map((choice) => ({
            ...choice,
            group: "mode",
            on: choice.id === selected,
          }))}
          onSelect={(id) =>
            props.onChange(NATIVE_MODES.find((candidate) => candidate === id) ?? null)
          }
        />
      }
    />
  );
}
