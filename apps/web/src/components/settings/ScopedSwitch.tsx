import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ComponentProps } from "react";

import { Switch } from "../ui/switch";
import type { SettingField } from "./scopedSettings";
import { useScopedSettingsMixed } from "./useScopedSettings";

export function ScopedSwitch({
  settingKeys,
  settingField,
  checked,
  ...props
}: ComponentProps<typeof Switch> & {
  settingKeys: readonly (keyof ServerSettings)[];
  /** The field of an object setting this switch edits. */
  settingField?: SettingField;
}) {
  const mixed = useScopedSettingsMixed(settingKeys, settingField);
  return <Switch {...props} mixed={mixed} checked={mixed ? false : checked} />;
}
