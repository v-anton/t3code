import { NATIVE_MEMORY_MODE_LABELS } from "@t3tools/client-runtime/memory-copy";
import { hasNativeMemoryMode } from "@t3tools/client-runtime/state/memory";
import {
  MAX_MEMORY_DAILY_EXTRACT_CAP,
  NativeMemoryMode,
  type MemorySettings,
} from "@t3tools/contracts/memory";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const DEFAULTS = DEFAULT_SERVER_SETTINGS.memory;
const NESTED_ROW_CLASSNAME = "px-0 py-2 sm:px-0";

/** The Labs switch for memory. Everything else about memory shows under it while it is on. */
export function UniversalMemoryRow() {
  const searchableSetting = useSearchableSetting();
  const { memory } = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("universal-memory-beta")}
      settingKeys={["memory"]}
      settingField="enabled"
      description={gt`Every agent shares one memory of your preferences, decisions and project facts, kept on the machine it runs on. Off by default, and each project can choose for itself.`}
      control={
        <ScopedSwitch
          settingKeys={["memory"]}
          settingField="enabled"
          checked={memory.enabled}
          onCheckedChange={(checked) => updateSettings({ memory: { enabled: Boolean(checked) } })}
          aria-label={gt`Universal memory`}
        />
      }
    >
      {memory.enabled ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <SettingsRow
            className={NESTED_ROW_CLASSNAME}
            title={gt`Memories`}
            description={gt`See, edit and forget what agents remember.`}
            control={
              <Button size="sm" variant="outline" render={<Link to="/settings/memory" />}>
                <T>Open Memory Manager</T>
              </Button>
            }
          />
          <AutoCaptureRows memory={memory} />
          <NativeModeRow memory={memory} />
          <InstanceNativeModeRows memory={memory} />
          <MarkdownExportRow memory={memory} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function AutoCaptureRows({ memory }: { readonly memory: MemorySettings }) {
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const capMixed = useScopedSettingsMixed(["memory"], "dailyExtractCap");
  const gt = useGT();
  const cap = memory.dailyExtractCap;
  return (
    <>
      <SettingsRow
        serverScoped
        {...searchableSetting("memory-auto-capture")}
        className={NESTED_ROW_CLASSNAME}
        settingKeys={["memory"]}
        settingField="autoExtractEnabled"
        description={gt`When a thread finishes, a background model call saves what is worth remembering. New memories wait for your review in the Memory Manager.`}
        control={
          <ScopedSwitch
            settingKeys={["memory"]}
            settingField="autoExtractEnabled"
            checked={memory.autoExtractEnabled}
            onCheckedChange={(checked) =>
              updateSettings({ memory: { autoExtractEnabled: Boolean(checked) } })
            }
            aria-label={gt`Auto-capture from finished threads`}
          />
        }
      />
      {memory.autoExtractEnabled ? (
        <SettingsRow
          serverScoped
          {...searchableSetting("memory-daily-limit")}
          className={NESTED_ROW_CLASSNAME}
          settingKeys={["memory"]}
          settingField="dailyExtractCap"
          description={gt`The most background model calls memory makes in a day.`}
          resetAction={
            capMixed || cap !== DEFAULTS.dailyExtractCap ? (
              <SettingResetButton
                ariaLabel={gt`Reset the daily auto-capture limit to default`}
                onClick={() =>
                  updateSettings({ memory: { dailyExtractCap: DEFAULTS.dailyExtractCap } })
                }
              />
            ) : null
          }
          control={
            <div className="w-24">
              <NumberField
                value={capMixed ? null : cap}
                min={0}
                max={MAX_MEMORY_DAILY_EXTRACT_CAP}
                size="sm"
                onValueCommitted={(value) => {
                  if (value === null || !Number.isInteger(value)) return;
                  if (!capMixed && value === cap) return;
                  updateSettings({ memory: { dailyExtractCap: value } });
                }}
              >
                <NumberFieldGroup>
                  <NumberFieldInput
                    aria-label={gt`Daily auto-capture limit`}
                    placeholder={capMixed ? gt`Mixed` : undefined}
                    onKeyDown={commitNumberFieldOnEnter}
                  />
                </NumberFieldGroup>
              </NumberField>
            </div>
          }
        />
      ) : null}
    </>
  );
}

const FOLLOW_DEFAULT = "default";

function NativeModeSelect({
  label,
  value,
  followsDefault = false,
  onChange,
}: {
  readonly label: string;
  /** Null while the selected environments differ. */
  readonly value: NativeMemoryMode | typeof FOLLOW_DEFAULT | null;
  /** Offers to follow the mode above instead of choosing one. */
  readonly followsDefault?: boolean;
  readonly onChange: (mode: NativeMemoryMode | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next === FOLLOW_DEFAULT) onChange(null);
        else if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={label}>
        <SelectValue>
          {value === null
            ? gt`Mixed`
            : value === FOLLOW_DEFAULT
              ? gt`Inherit default`
              : m(NATIVE_MEMORY_MODE_LABELS[value])}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {followsDefault ? (
          <SelectItem value={FOLLOW_DEFAULT}>
            <T>Inherit default</T>
          </SelectItem>
        ) : null}
        {(["bridge", "coexist", "t3-authoritative"] as const).map((mode) => (
          <SelectItem key={mode} value={mode}>
            {m(NATIVE_MEMORY_MODE_LABELS[mode])}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function NativeModeRow({ memory }: { readonly memory: MemorySettings }) {
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["memory"], "nativeMode");
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("memory-native-mode")}
      className={NESTED_ROW_CLASSNAME}
      settingKeys={["memory"]}
      settingField="nativeMode"
      description={gt`Claude and Copilot also keep a memory of their own. Bridge saves what Copilot learns in T3 Code instead; Claude keeps its own. Keep separate changes neither. Turn off stops both.`}
      resetAction={
        mixed || memory.nativeMode !== DEFAULTS.nativeMode ? (
          <SettingResetButton
            ariaLabel={gt`Reset agents' own memory to default`}
            onClick={() => updateSettings({ memory: { nativeMode: DEFAULTS.nativeMode } })}
          />
        ) : null
      }
      control={
        <NativeModeSelect
          label={gt`Agents' own memory`}
          value={mixed ? null : memory.nativeMode}
          onChange={(nativeMode) => {
            if (nativeMode !== null) updateSettings({ memory: { nativeMode } });
          }}
        />
      }
    />
  );
}

/** One row for each configured agent with a memory of its own, on every selected environment. */
function InstanceNativeModeRows({ memory }: { readonly memory: MemorySettings }) {
  const { targets, target } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (target === null) return null;
  const providersOf = (environmentId: typeof target.environmentId) =>
    providersByEnvironment.get(environmentId) ?? [];
  const entries = providerInstanceEntriesFor(
    providersOf(target.environmentId),
    target.settings,
    null,
  ).filter(
    (entry) =>
      entry.enabled &&
      hasNativeMemoryMode(entry.driverKind) &&
      targets.every(({ environmentId }) =>
        providersOf(environmentId).some(({ instanceId }) => instanceId === entry.instanceId),
      ),
  );
  const modeOf = (settings: MemorySettings, instanceId: ProviderInstanceId) =>
    settings.providerNativeModes[instanceId] ?? FOLLOW_DEFAULT;
  return entries.map(({ instanceId, displayName }) => {
    const mode = modeOf(memory, instanceId);
    const mixed = targets.some(({ settings }) => modeOf(settings.memory, instanceId) !== mode);
    return (
      <SettingsRow
        key={instanceId}
        serverScoped
        className={NESTED_ROW_CLASSNAME}
        managedPaths={[`memory.providerNativeModes.${instanceId}`]}
        title={<span dir={textDirection(displayName)}>{displayName}</span>}
        control={
          <NativeModeSelect
            label={gt`${{ agent: displayName }}'s own memory`}
            value={mixed ? null : mode}
            followsDefault
            onChange={(next) =>
              updateSettings({ memory: { providerNativeModes: { [instanceId]: next } } })
            }
          />
        }
      />
    );
  });
}

function MarkdownExportRow({ memory }: { readonly memory: MemorySettings }) {
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("memory-markdown-export")}
      className={NESTED_ROW_CLASSNAME}
      settingKeys={["memory"]}
      settingField="markdownExportEnabled"
      description={gt`Keep a Markdown copy of each project's memories in the memory folder of this server's T3 home. Changes to the copy are overwritten.`}
      control={
        <ScopedSwitch
          settingKeys={["memory"]}
          settingField="markdownExportEnabled"
          checked={memory.markdownExportEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ memory: { markdownExportEnabled: Boolean(checked) } })
          }
          aria-label={gt`Export read-only Markdown`}
        />
      }
    />
  );
}
