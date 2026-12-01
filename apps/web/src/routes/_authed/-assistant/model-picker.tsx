import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxSeparator,
  ComboboxTrigger,
  cn,
} from "@folio/ui";
import { useTranslations } from "use-intl";
import type { ProviderModels } from "@/lib/queries/assistant";

// The models the owner's keys can use, grouped by provider and searchable: OpenRouter alone lists
// hundreds. A provider whose list failed shows why instead of its models.

export function ModelPicker({
  groups,
  value,
  onChange,
  placeholder,
  ariaLabel,
  side = "bottom",
  disabled,
  className,
}: {
  groups: ReadonlyArray<ProviderModels>;
  value: string | undefined;
  onChange: (ref: string) => void;
  placeholder: string;
  ariaLabel: string;
  side?: "top" | "bottom";
  disabled?: boolean;
  className?: string;
}) {
  const t = useTranslations("Settings");
  return (
    <Combobox
      value={value}
      onValueChange={onChange}
      disabled={disabled}
      labels={{ empty: t("noModels"), inputPlaceholder: placeholder }}
    >
      <ComboboxTrigger className={cn("min-w-0", className)}>
        <ComboboxInput aria-label={ariaLabel} placeholder={placeholder} />
      </ComboboxTrigger>
      <ComboboxContent side={side} className="w-80 max-w-full">
        <ComboboxList ariaLabel={ariaLabel} className="max-h-80 p-2">
          <ComboboxEmpty>{t("noModels")}</ComboboxEmpty>
          {groups.map((group, index) => (
            <ComboboxGroup key={group.provider}>
              {index > 0 ? <ComboboxSeparator /> : null}
              <ComboboxLabel>{group.label}</ComboboxLabel>
              {group.ok ? null : (
                <p className="px-2 py-1 text-destructive text-xs">
                  {t("modelsFailed", { provider: group.label, detail: group.detail ?? "" })}
                </p>
              )}
              {group.models.map((model) => (
                <ComboboxItem
                  key={model.ref}
                  value={model.ref}
                  textValue={model.name}
                  keywords={[model.id, group.label]}
                >
                  <span className="block min-w-0 truncate">{model.name}</span>
                </ComboboxItem>
              ))}
            </ComboboxGroup>
          ))}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
