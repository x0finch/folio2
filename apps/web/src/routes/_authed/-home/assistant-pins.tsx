import { toast } from "@folio/ui";
import { Pin, X } from "@folio/ui/icons";
import { GlassButton } from "@folio/ui/liquid-glass/glass-button";
import { GlassCard } from "@folio/ui/liquid-glass/glass-card";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { assistantStatusQuery, type PinView, pinsQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { dismissPin } from "@/lib/server/assistant";

// The lines the assistant pinned where the owner looks anyway. Its words can still be about the
// owner's money, so hide balances masks them like everything else it says.

function useDismissPin() {
  const t = useTranslations("Bot");
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (key: string) => dismissPin({ data: { key } }),
    onError: () => toast.error(t("pins.dismissFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.pins"),
  });
}

/** Until when, as one quiet line; why it was pinned is the assistant's own note and stays hidden. */
function PinMeta({ pin }: { pin: PinView }) {
  const t = useTranslations("Bot");
  const format = useFormatter();
  return (
    <span className="text-muted-foreground text-xs">
      {t("pins.until", { date: format.dateTime(pin.until, { month: "short", day: "numeric" }) })}
    </span>
  );
}

/** The overview's pin, under the total: what it says, until when, and a way to take it down. */
export function OverviewPin() {
  const t = useTranslations("Bot");
  const pins = useQuery(pinsQuery()).data ?? [];
  const name = useQuery(assistantStatusQuery()).data?.name ?? null;
  const dismiss = useDismissPin();
  const pin = pins.find((candidate) => candidate.place === "overview");
  if (!pin || (dismiss.isPending && dismiss.variables === pin.key)) return null;
  return (
    <GlassCard className="flex items-center gap-3 rounded-3xl px-4 py-3" data-slot="overview-pin">
      <Pin className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <p className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-1 text-sm">
        <span className="break-words">
          <Sensitive>{pin.text}</Sensitive>
        </span>
        <span className="text-muted-foreground text-xs">
          {name ? `${t("pins.from", { name })} · ` : null}
          <PinMeta pin={pin} />
        </span>
      </p>
      <GlassButton
        size="sm"
        aria-label={t("pins.dismiss")}
        icon={<X className="size-5" />}
        className="w-8 shrink-0 !px-0"
        onClick={() => dismiss.mutate(pin.key)}
      />
    </GlassCard>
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
