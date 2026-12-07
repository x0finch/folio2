import { cn, LogoAvatar } from "@folio/ui";
import { AvatarStack } from "@/components/avatar-stack";
import { Sensitive } from "@/components/sensitive";
import { formatNumber, signedPct } from "@/lib/core/format-number";
import { useDisplayValue } from "@/lib/hooks/use-display-value";
import { deltaTone, NO_VALUE } from "@/routes/_authed/-home/holdings/value-delta";
import type { TokenRowItem } from "./token-row";

// The home list's row: name and amount on the leading edge, then two aligned columns, the 24h
// move as a percentage and the value. Phones keep only the value.
export function LedgerRowContent({
  item,
  sources,
}: {
  item: TokenRowItem;
  sources?: { logo?: string; name: string; k: string }[];
}) {
  const usd = useDisplayValue();
  const pct = item.gain24h?.pct ?? null;
  const pctText = pct == null ? NO_VALUE : signedPct(pct);
  // A move that rounds to 0.0% reads as unchanged, so it takes no colour either.
  const tone = pctText === signedPct(0) ? deltaTone(0) : deltaTone(item.gain24h?.amount ?? null);
  return (
    <div className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 sm:grid-cols-[minmax(0,1fr)_6rem_7.5rem]">
      <div className="flex min-w-0 items-center gap-3">
        <LogoAvatar src={item.logo} fallback={item.symbol} size="md" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            {/* select-text: the name is content and must stay copyable inside the row button. */}
            <span className="min-w-0 select-text truncate font-medium text-sm">{item.name}</span>
            {sources && sources.length > 1 ? <AvatarStack items={sources} /> : null}
          </div>
          {item.amount != null && (
            <span className="truncate font-mono text-muted-foreground text-xs tabular-nums">
              {/* Masks the holding amount, keeps the symbol (public token name). */}
              <Sensitive>{formatNumber(item.amount)}</Sensitive> {item.symbol}
            </span>
          )}
        </div>
      </div>
      <span className={cn("hidden text-right font-mono text-xs tabular-nums sm:block", tone)}>
        {pctText}
      </span>
      <span
        className={cn(
          "select-text text-right font-mono text-sm tabular-nums",
          item.value == null ? "text-muted-foreground" : item.value < 0 && "text-neg",
        )}
      >
        {item.value == null ? NO_VALUE : <Sensitive>{usd(item.value)}</Sensitive>}
      </span>
    </div>
  );
}
