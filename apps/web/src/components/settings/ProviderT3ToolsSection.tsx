import { useAtomValue } from "@effect/atom-react";
import {
  providerCapabilityProfileSetting,
  T3_TOOLS_HELP,
  T3_TOOLS_LABEL,
  withProviderCapabilityProfile,
} from "@t3tools/client-runtime/capability-profile-choices";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import { useMessages } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { ManagedNotice } from "../ManagedPolicy";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SaveMark, useSaveFeedback } from "./SaveFeedback";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** The limit on the T3 tools of every thread on a provider instance. */
export function ProviderT3ToolsSection({
  environmentId,
  instance,
  readOnly,
  onUpdate,
}: {
  readonly environmentId: EnvironmentId;
  readonly instance: ProviderInstanceConfig;
  readonly readOnly: boolean;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
}) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { status, track } = useSaveFeedback();
  const setting = providerCapabilityProfileSetting(config, instance, m);
  if (setting === null) return null;
  const current = setting.options.find((option) => option.selected);
  return (
    <SettingsSection title={m(T3_TOOLS_LABEL)} hideTitle>
      <SettingsRow
        title={
          <>
            {m(T3_TOOLS_LABEL)}
            <SaveMark status={status} />
          </>
        }
        description={current?.id === "off" ? current.description : m(T3_TOOLS_HELP)}
        status={setting.managedNote ? <ManagedNotice>{setting.managedNote}</ManagedNotice> : null}
        control={
          <Select
            value={current?.id ?? null}
            disabled={readOnly}
            onValueChange={(id) => {
              if (id !== null && id !== current?.id) {
                track(onUpdate(withProviderCapabilityProfile(instance, id)));
              }
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={m(T3_TOOLS_LABEL)}>
              <SelectValue>{current?.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {setting.options.map(({ id, label, description, disabled }) => (
                <SelectItem hideIndicator key={id} value={id} disabled={disabled}>
                  <span className="grid max-w-72 min-w-0 gap-0.5 py-0.5">
                    <span>{label}</span>
                    {description ? (
                      <span className="text-xs leading-4 text-muted-foreground">{description}</span>
                    ) : null}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
    </SettingsSection>
  );
}
