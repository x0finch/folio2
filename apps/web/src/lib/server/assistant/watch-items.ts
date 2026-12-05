import { createHash } from "node:crypto";
import type { WatchItem } from "@folio/bot/capabilities";
import { parseFeed } from "htmlparser2";
import { pageText } from "./web-text";

// What a watched source shows, as items the kernel can tell apart: a feed's entries, a JSON list's
// members, or the whole page as one item named by its content, so a change reads as a new item.

const XML = /xml\b/i;
const JSON_TYPE = /json\b/i;
const MAX_ITEMS = 200;
const MAX_TEXT_CHARS = 2_000;
/** Fields a JSON record is told apart by, then the ones that say what it is, in order. */
const ID_FIELDS = ["id", "guid", "uuid", "url", "link", "hash"];
const TEXT_FIELDS = ["title", "headline", "name", "text", "summary", "description"];

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const firstText = (record: Record<string, unknown>, fields: ReadonlyArray<string>) =>
  fields
    .map((field) => record[field])
    .find((value) => typeof value === "string" || typeof value === "number");

const feedItems = (body: string): ReadonlyArray<WatchItem> | undefined => {
  const feed = parseFeed(body);
  if (feed === null || feed.items.length === 0) return undefined;
  return feed.items.map((entry) => {
    const text = [entry.title, entry.description, entry.link].filter(Boolean).join("\n");
    return { id: entry.id ?? entry.link ?? digest(text), text };
  });
};

/** The list a JSON document is about: itself, or its only array of records. */
const listOf = (parsed: unknown): ReadonlyArray<Record<string, unknown>> | undefined => {
  if (Array.isArray(parsed)) return parsed.every(isRecord) ? parsed : undefined;
  if (!isRecord(parsed)) return undefined;
  const lists = Object.values(parsed).filter(
    (value): value is Array<Record<string, unknown>> =>
      Array.isArray(value) && value.length > 0 && value.every(isRecord),
  );
  return lists.length === 1 ? lists[0] : undefined;
};

const jsonItems = (body: string): ReadonlyArray<WatchItem> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  return listOf(parsed)?.map((record) => {
    const whole = JSON.stringify(record);
    const said = firstText(record, TEXT_FIELDS);
    const id = firstText(record, ID_FIELDS);
    return {
      id: id === undefined ? digest(whole) : String(id),
      text: said === undefined ? whole : `${said}\n${whole}`,
    };
  });
};

/** `undefined` when the body is not text at all. */
export const itemsOf = (
  contentType: string,
  body: string,
): ReadonlyArray<WatchItem> | undefined => {
  const structured = XML.test(contentType)
    ? feedItems(body)
    : JSON_TYPE.test(contentType)
      ? jsonItems(body)
      : undefined;
  if (structured !== undefined)
    return structured
      .slice(0, MAX_ITEMS)
      .map((item) => ({ id: item.id, text: item.text.slice(0, MAX_TEXT_CHARS) }));
  const page = pageText(contentType, body, Number.MAX_SAFE_INTEGER, false);
  if (page.kind !== "text") return undefined;
  return [{ id: digest(page.text), text: page.text.slice(0, MAX_TEXT_CHARS) }];
};

/** The body as JSON when the source says it is: what a watch on a number reads its number from. */
export const jsonOf = (contentType: string, body: string): unknown => {
  if (!JSON_TYPE.test(contentType)) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};
