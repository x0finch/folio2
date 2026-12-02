import { Switch, type SwitchProps } from "@folio/ui";
import type { ReactNode } from "react";

export function SettingRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-sm">{label}</span>
      {children}
    </div>
  );
}

// The row is a <label>, so clicking the text toggles the switch (a button is a labelable control).
export function SettingSwitchRow({
  label,
  ...props
}: { label: string } & Omit<SwitchProps, "ariaLabel" | "label">) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is beUI's Switch, a <button role="switch"> inside
    <label className="flex cursor-pointer items-center justify-between gap-4">
      <span className="text-sm">{label}</span>
      <Switch {...props} ariaLabel={label} />
    </label>
  );
}
