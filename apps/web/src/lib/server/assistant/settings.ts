import { BUDGET_NAMESPACE, makeLocalTime } from "@folio/bot/capabilities";
import { Database } from "@folio/db";
import { z } from "zod";
import { resolveCurrency } from "@/lib/server/preferences/currency-detect";
import { serverFn } from "@/lib/server/server-fn";
import { ASSISTANT_DAILY_TOKENS } from "./capabilities";
import {
  type AssistantState,
  DEFAULT_CURRENCY,
  DEFAULT_TIME_ZONE,
  isTimeZone,
  parseSpentTokens,
} from "./readiness";
import { isWorking, readAssistant } from "./state";

export const handleGetAssistantSettings = serverFn("getAssistantSettings")(function* () {
  const settings = yield* (yield* Database).assistant.settings();
  return {
    defaultModel: settings.defaultModel,
    choreModel: settings.choreModel,
    timeZone: settings.timeZone ?? DEFAULT_TIME_ZONE,
    /** False until the owner's browser sent its zone; the page sends it then. */
    timeZoneSet: settings.timeZone !== null && settings.timeZone !== undefined,
    currency: settings.currency ?? DEFAULT_CURRENCY,
  };
});

export const SetTimeZoneInput = z.object({
  timeZone: z.string().refine(isTimeZone, "not an IANA time zone"),
});

export const handleSetTimeZone = serverFn("setTimeZone")(function* (
  data: z.infer<typeof SetTimeZoneInput>,
) {
  yield* (yield* Database).assistant.updateSettings({ timeZone: data.timeZone });
  return { timeZone: data.timeZone };
});

// The display currency lives in the browser; the assistant keeps its own copy to report in.
export const SetAssistantCurrencyInput = z.object({
  code: z.string().refine((code) => resolveCurrency(code).code === code, "unsupported currency"),
});

export const handleSetAssistantCurrency = serverFn("setAssistantCurrency")(function* (
  data: z.infer<typeof SetAssistantCurrencyInput>,
) {
  yield* (yield* Database).assistant.updateSettings({ currency: data.code });
  return { currency: data.code };
});

/** What the owner sees about the assistant: whether it can run, what to fix, and today's spend. */
export const handleGetAssistantStatus = serverFn("getAssistantStatus")(function* () {
  const { settings, kernel, readiness } = yield* readAssistant;
  const timeZone = settings.timeZone ?? DEFAULT_TIME_ZONE;
  const today = makeLocalTime(timeZone).dateKey(Date.now());
  const spent = yield* (yield* Database).assistant.doc(BUDGET_NAMESPACE, today);
  const state: AssistantState =
    readiness.state !== "ready" ? readiness.state : kernel.paused ? "paused" : "active";
  return {
    state,
    fix: readiness.state === "ready" ? null : (readiness.fix ?? null),
    pausedBecause: state === "paused" ? (kernel.reason ?? null) : null,
    defaultModel: settings.defaultModel,
    timeZone,
    tokensToday: parseSpentTokens(spent?.body),
    dailyTokenBudget: ASSISTANT_DAILY_TOKENS,
    name: settings.name,
    /** A run is in progress: Stop has something to stop. */
    working: state === "active" || state === "paused" ? yield* isWorking : false,
  };
});
