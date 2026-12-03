import { X } from "@folio/ui/icons";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { pinsQuery } from "@/lib/queries/assistant";
import { PinMeta, useDismissPin } from "@/routes/_authed/-home/assistant-pins";
import { ICON_BUTTON } from "./sheet-styles";

/** Every pin still up: where it is, what it says, until when and why; any can be taken down. */
export function PinsTab() {
  const t = useTranslations("Bot.pins");
  const { data: pins } = useSuspenseQuery(pinsQuery());
  const dismiss = useDismissPin();
  const shown = pins.filter((pin) => !(dismiss.isPending && dismiss.variables === pin.key));
  if (shown.length === 0)
    return <p className="py-8 text-center text-muted-foreground text-sm">{t("empty")}</p>;
  return (
    <ul className="flex flex-col gap-4 pt-4">
      {shown.map((pin) => (
        <li key={pin.key} className="flex items-start gap-3" data-pin={pin.key}>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="text-muted-foreground text-xs">
              {pin.place === "overview"
                ? t("overview")
                : pin.symbol
                  ? t("holding", { token: pin.symbol })
                  : t("holdingUnnamed")}
            </span>
            <p className="break-words text-sm">
              <Sensitive>{pin.text}</Sensitive>
            </p>
            <PinMeta pin={pin} />
          </div>
          <button
            type="button"
            className={ICON_BUTTON}
            aria-label={t("dismiss")}
            onClick={() => dismiss.mutate(pin.key)}
          >
            <X />
          </button>
        </li>
      ))}
    </ul>
  );
}
