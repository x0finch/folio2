import { NumberTicker } from "@folio/ui";
import { useBalancePrivacy } from "@/lib/hooks/use-balance-privacy";
import { useDisplayValue, useFormattingKey } from "@/lib/hooks/use-display-value";
import { usePreferCurrency } from "@/lib/hooks/use-prefer-currency";
import { Sensitive } from "./sensitive";

// The ticker rounds internally, so only the integer part rolls and the fraction is rendered
// separately. Scrubbing swaps the value on the same instance: a plain <span> has different
// metrics than the ticker's 1.1em×1ch columns and would make the layout jump.
const SCRUB_ROLL_SECONDS = 0.15;

export function AmountTicker({
  value,
  scrubbing = false,
  compact = false,
  className,
  fractionClassName,
}: {
  value: number;
  scrubbing?: boolean;
  /** The whole compact string rolls; compact notation already rounds, so no fraction split. */
  compact?: boolean;
  className?: string;
  fractionClassName?: string;
}) {
  const usd = useDisplayValue();
  const { rate } = usePreferCurrency();
  const { hidden } = useBalancePrivacy();
  const formattingKey = useFormattingKey();
  // Static blurred value when hidden: a rolling ticker would re-rasterize the blur every frame.
  if (hidden) {
    return (
      <Sensitive className={className}>
        {compact ? usd(value, { compact: true }) : usd(value)}
      </Sensitive>
    );
  }
  const formatted = usd(value);
  const dot = formatted.lastIndexOf(".");
  const fraction = dot >= 0 ? formatted.slice(dot + 1) : null;
  // Past 1e8 the formatter shortens on its own ("¥1.17B", "$5.93e19"): what follows the point is
  // then part of one figure, not cents to set apart.
  if (compact || (fraction != null && !/^\d+$/.test(fraction))) {
    return (
      <NumberTicker
        key={formattingKey}
        value={value}
        startOnView={false}
        duration={scrubbing ? SCRUB_ROLL_SECONDS : undefined}
        stagger={scrubbing ? 0 : undefined}
        format={(n) => (compact ? usd(n, { compact: true }) : usd(n))}
        className={className}
      />
    );
  }
  // The rolling part is the integer of the formatted display-currency figure, so both halves come
  // from one conversion and one rounding; truncating the USD value first drops a whole unit
  // whenever the conversion crosses an integer.
  const whole = Number((dot >= 0 ? formatted.slice(0, dot) : formatted).replace(/\D/g, ""));
  return (
    <span className="flex items-baseline">
      {/* Not the raw value: the ticker rounds, so $999.60 would become "$1,000" + ".60".
          startOnView={false} because streamed / hydrated numbers are already on screen. Scrubbing
          shortens the roll and drops the per-digit stagger. */}
      <NumberTicker
        key={formattingKey}
        value={value < 0 ? -whole : whole}
        startOnView={false}
        duration={scrubbing ? SCRUB_ROLL_SECONDS : undefined}
        stagger={scrubbing ? 0 : undefined}
        format={(n) => usd(n * rate).split(".")[0]}
        className={className}
      />
      {fraction && <span className={fractionClassName}>.{fraction}</span>}
    </span>
  );
}
