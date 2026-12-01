import { type Provider, parseModelRef } from "@folio/bot-effect-ai";
import { Option } from "effect";

// What the assistant needs before it may run, and what the owner is told to fix. Pure, so the rules
// are tested without a database.

export const DEFAULT_TIME_ZONE = "UTC";
export const DEFAULT_CURRENCY = "USD";

/** The reason the kernel's pause carries when the owner paused; any other reason is a fault to fix. */
export const OWNER_PAUSE_REASON = "paused by the owner";

export type AssistantState = "dormant" | "needs-key" | "needs-default" | "paused" | "active";

export interface Readiness {
  readonly state: Exclude<AssistantState, "paused" | "active"> | "ready";
  readonly fix?: string | undefined;
}

export const PROVIDER_LABELS: Record<Provider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};

/** No key at all is dormant: Folio works as before and nothing runs. */
export const readinessOf = (
  providers: ReadonlyArray<string>,
  defaultModel: string | null,
): Readiness => {
  if (providers.length === 0)
    return { state: "dormant", fix: "Add an API key for Anthropic, OpenAI or OpenRouter." };
  const ref = Option.getOrUndefined(parseModelRef(defaultModel ?? ""));
  if (ref === undefined) return { state: "needs-default", fix: "Choose a default model." };
  if (!providers.includes(ref.provider))
    return {
      state: "needs-key",
      fix: `Add an API key for ${PROVIDER_LABELS[ref.provider]}, or choose a model from a provider you have a key for.`,
    };
  return { state: "ready" };
};

export interface KernelState {
  readonly paused: boolean;
  readonly reason?: string | undefined;
}

/** The kernel's own pause document; anything unreadable is "running", as the kernel reads it. */
export const parseKernelState = (body: string | undefined): KernelState => {
  if (body === undefined) return { paused: false };
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return { paused: false };
    const { paused, reason } = parsed as { paused?: unknown; reason?: unknown };
    return { paused: paused === true, reason: typeof reason === "string" ? reason : undefined };
  } catch {
    return { paused: false };
  }
};

/** Whether `zone` is an IANA zone this runtime knows. */
export const isTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone.trim() === zone && zone !== "";
  } catch {
    return false;
  }
};

/** Today's spend from the budget capability's day document; unreadable reads as nothing spent. */
export const parseSpentTokens = (body: string | undefined): number => {
  if (body === undefined) return 0;
  try {
    const { tokens } = JSON.parse(body) as { tokens?: unknown };
    return typeof tokens === "number" && Number.isFinite(tokens) ? Math.max(0, tokens) : 0;
  } catch {
    return 0;
  }
};
