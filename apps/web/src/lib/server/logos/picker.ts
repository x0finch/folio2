import { Oracle } from "@folio/oracle";
import { DEFAULT_TOP_N, tokenTicket, type UpstreamToken } from "@folio/oracle-basic";
import { Effect } from "effect";
import { pickerLogoUrl } from "@/lib/core/logo";
import { type TokenOption, toOption } from "@/lib/core/token-model";
import { NAMER } from "@/lib/server/oracle";
import { createMemoryCache } from "@/lib/server/platform/memory-cache";
import { serveLogo } from "./serve";

// Picker rows (catalogue, search) are upstream tokens with no row of their own, so their logo
// can't be served by token id. The browser gets a ticket-keyed proxy URL instead, and this
// process remembers which upstream URL each ticket stands for.

/** Outlives the catalogue and search caches, so a URL they hand out still resolves. */
const PICKER_LOGO_TTL_MS = 24 * 60 * 60 * 1000;
const PICKER_LOGO_MAX_BYTES = 2 * 1024 * 1024;

const upstreamLogoByTicket = createMemoryCache<string>({
  maxBytes: PICKER_LOGO_MAX_BYTES,
  ttlMs: PICKER_LOGO_TTL_MS,
});

export function toPickerOption(token: UpstreamToken): TokenOption {
  const option = toOption(token);
  if (!token.logo) return option;
  upstreamLogoByTicket.set(option.ticket, token.logo, option.ticket.length + token.logo.length);
  return { ...option, logo: pickerLogoUrl(option.ticket) };
}

// After a restart the memory is empty while browsers still hold the URLs; the catalogue
// (persisted, no upstream call) covers nearly all of them.
const fromCatalogue = (ticket: string) =>
  Effect.gen(function* () {
    const ref = tokenTicket.decode(ticket, NAMER);
    if (!ref) return undefined;
    const top = yield* Effect.flatMap(Oracle, (o) => o.tokens.topTokens(DEFAULT_TOP_N));
    return top.find((t) => t.ref === ref)?.logo;
  });

export const pickerLogo = Effect.fn("pickerLogo")(function* (ticket: string) {
  const url = upstreamLogoByTicket.get(ticket) ?? (yield* fromCatalogue(ticket));
  return yield* Effect.promise(() => serveLogo(async () => url, { private: true }));
});
