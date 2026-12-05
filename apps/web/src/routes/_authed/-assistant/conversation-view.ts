import type { AssistantStatus, ConversationItem, ConversationPage } from "@/lib/queries/assistant";

// How the page reads the conversation: pure, so it is tested without rendering.

/** Proper nouns, as the providers write them; the server labels its own lists the same way. */
export const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};

/** The mark the server leaves where it cut a pasted secret (`SECRET_REMOVED` in `@folio/bot`). */
const SECRET_MARK = "[secret removed]";

/** A letter's text with each removed secret said in the reader's own words. */
export const withSecretsWorded = (text: string, word: string): string =>
  text.split(SECRET_MARK).join(word);

/** The zone the thread's times read in: the one set for the assistant, else this browser's. */
export const threadTimeZone = (
  settings: { readonly timeZone: string; readonly timeZoneSet: boolean } | undefined,
  browser: string | undefined,
): string => (settings?.timeZoneSet ? settings.timeZone : (browser ?? settings?.timeZone ?? "UTC"));

/** `provider:model` → its two halves; anything else names no model. */
export const splitModelRef = (ref: string | null | undefined) => {
  const at = ref?.indexOf(":") ?? -1;
  if (!ref || at <= 0 || at === ref.length - 1) return undefined;
  return { provider: ref.slice(0, at), model: ref.slice(at + 1) };
};

/**
 * Pages arrive newest first; the thread reads oldest first. A page fetched before new messages
 * arrived can overlap the newest one, so items are kept once, by id.
 */
export const threadOf = (pages: ReadonlyArray<ConversationPage>): ConversationItem[] => {
  const seen = new Set<string>();
  const items: ConversationItem[] = [];
  for (const page of pages.toReversed()) {
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  // A message waiting for quiet hours to end has not reached the owner yet.
  return items
    .filter(
      (item) =>
        item.kind === "letter" ||
        item.kind === "topic" ||
        (item.status !== "pending" && item.status !== "sending"),
    )
    .toSorted((a, b) => a.at - b.at);
};

/**
 * The notice the system sent when it asked for an approval says the same as the card shown for
 * it while it waits; the thread keeps only the card.
 */
export const withoutAnnouncedApprovals = (
  items: ReadonlyArray<ConversationItem>,
  approvalIds: ReadonlyArray<string>,
): ConversationItem[] =>
  items.filter(
    (item) =>
      item.kind !== "message" ||
      !item.system ||
      !approvalIds.some((id) => item.text.includes(`Request id: ${id}`)),
  );

/** A letter the assistant will never answer, or a message that never arrived. */
export const undelivered = (item: ConversationItem): boolean =>
  item.kind === "topic"
    ? false
    : item.kind === "letter"
      ? item.status === "dead" || item.status === "cancelled"
      : item.status === "failed" || item.status === "unknown";

/** Past one and a half times the daily budget the assistant leaves its own work until its midnight. */
const BUDGET_STOP_FACTOR = 1.5;

export const budgetSpent = (status: Pick<AssistantStatus, "tokensToday" | "dailyTokenBudget">) =>
  status.tokensToday >= status.dailyTokenBudget * BUDGET_STOP_FACTOR;

/** "propose_goals" → "propose goals", "getHistory" → "get history". */
export const toolWords = (tool: string): string =>
  tool
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();

export interface ApprovalArg {
  readonly name: string;
  readonly value: string;
}

/** The arguments as lines a person reads: text as written, anything else as compact JSON. */
export const approvalArgs = (json: string): ApprovalArg[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return json === "" ? [] : [{ name: "", value: json }];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return [{ name: "", value: JSON.stringify(parsed) }];
  const entries = Object.entries(parsed);
  // A lone argument is the request itself; its name only adds noise.
  return entries.map(([name, value]) => ({
    name: entries.length === 1 ? "" : toolWords(name),
    value: typeof value === "string" ? value : JSON.stringify(value),
  }));
};

const FENCE = /^\s*(```|~~~)/;
const CHART_FENCE = /^\s*```chart\b/;
const LEADS_ON = /[:：]\s*$/;

/**
 * An answer as the bubbles it is shown in: one per paragraph, the way a person sends a few short
 * messages. A code block stays whole, and a line that introduces what follows stays with it. A
 * chart is always a bubble of its own, whatever it is written against: it is drawn as a card, and
 * a card inside a bubble of text reads as part of a sentence.
 */
export const bubblesOf = (text: string): ReadonlyArray<string> => {
  const bubbles: string[] = [];
  let lines: string[] = [];
  let fenced = false;
  const close = () => {
    const chunk = lines.join("\n").trim();
    lines = [];
    if (chunk === "") return;
    const last = bubbles.at(-1);
    if (last !== undefined && LEADS_ON.test(last) && !CHART_FENCE.test(chunk))
      bubbles[bubbles.length - 1] = `${last}\n\n${chunk}`;
    else bubbles.push(chunk);
  };
  let charting = false;
  for (const line of text.split("\n")) {
    const opensChart = !fenced && CHART_FENCE.test(line);
    if (opensChart) close();
    if (FENCE.test(line)) fenced = !fenced;
    if (!fenced && line.trim() === "") close();
    else lines.push(line);
    if (opensChart) charting = true;
    else if (charting && !fenced) {
      charting = false;
      close();
    }
  }
  close();
  return bubbles;
};
