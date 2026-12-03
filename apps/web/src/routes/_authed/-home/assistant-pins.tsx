import { toast } from "@folio/ui";
import { Pin, X } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "use-intl";
import { IconButton } from "@/components/icon-button";
import { Sensitive } from "@/components/sensitive";
import { assistantStatusQuery, type PinView, pinsQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { dismissPin } from "@/lib/server/assistant";

// The lines the assistant pinned where the owner looks anyway. Its words can still be about the
// owner's money, so hide balances masks them like everything else it says.

export function useDismissPin() {
  const t = useTranslations("Bot");
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (key: string) => dismissPin({ data: { key } }),
    onError: () => toast.error(t("pins.dismissFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.pins"),
  });
}

/** Until when, and why, as one quiet line. */
export function PinMeta({ pin }: { pin: PinView }) {
  const t = useTranslations("Bot");
  const format = useFormatter();
  const until = t("pins.until", {
    date: format.dateTime(pin.until, { month: "short", day: "numeric" }),
  });
  return (
    <span className="text-muted-foreground text-xs">
      {until}
      {pin.why ? (
        <>
          {" · "}
          <Sensitive>{t("pins.why", { why: pin.why })}</Sensitive>
        </>
      ) : null}
    </span>
  );
}

/** The overview's pin, under the total: what it says, until when and why, and a way to take it down. */
export function OverviewPin() {
  const t = useTranslations("Bot");
  const pins = useQuery(pinsQuery()).data ?? [];
  const name = useQuery(assistantStatusQuery()).data?.name ?? null;
  const dismiss = useDismissPin();
  const pin = pins.find((candidate) => candidate.place === "overview");
  if (!pin || (dismiss.isPending && dismiss.variables === pin.key)) return null;
  return (
    <div
      className="flex items-start gap-3 rounded-2xl bg-muted/60 px-4 py-3"
      data-slot="overview-pin"
    >
      <Pin className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="break-words text-sm">
          <Sensitive>{pin.text}</Sensitive>
        </p>
        <span className="flex flex-wrap gap-x-1">
          {name ? (
            <span className="text-muted-foreground text-xs">{t("pins.from", { name })} ·</span>
          ) : null}
          <PinMeta pin={pin} />
        </span>
      </div>
      <IconButton
        aria-label={t("pins.dismiss")}
        className="shrink-0"
        onClick={() => dismiss.mutate(pin.key)}
      >
        <X />
      </IconButton>
    </div>
  );
}

/** The holdings' pins, by token: each shows as a line in its row. */
export function useHoldingPins(): ReadonlyMap<string, PinView> {
  const pins = useQuery(pinsQuery()).data ?? [];
  return new Map(
    pins.flatMap((pin) => (pin.place === "holding" && pin.tokenId ? [[pin.tokenId, pin]] : [])),
  );
}

/** A holding's pin inside its row (a button already, so no control of its own: the list dismisses). */
export function HoldingPinLine({ pin }: { pin: PinView }) {
  return (
    <span
      className="mt-2 flex items-start gap-2 text-muted-foreground text-xs"
      data-slot="holding-pin"
    >
      <Pin className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        <Sensitive>{pin.text}</Sensitive>
      </span>
    </span>
  );
}
