import { convert } from "html-to-text";

// What a fetched page reads as for the assistant: HTML as plain text with its links, JSON and plain
// text as they came, anything else refused. Cut to a size a run can afford.

export type PageText =
  | { readonly kind: "text"; readonly text: string; readonly truncated: boolean }
  | { readonly kind: "unreadable"; readonly reason: string };

const HTML = /^(text\/html|application\/xhtml\+xml)\b/i;
const TEXTUAL = /^(text\/|application\/(json|[\w.+-]+\+json|xml|[\w.+-]+\+xml|javascript)\b)/i;
const BLANK_LINES = /\n{3,}/g;

const htmlToText = (html: string): string =>
  convert(html, {
    wordwrap: false,
    selectors: [
      { selector: "img", format: "skip" },
      { selector: "nav", format: "skip" },
      { selector: "footer", format: "skip" },
      // Rows and columns kept apart: by default a table's cells run together into one number.
      { selector: "table", format: "dataTable" },
      { selector: "a", options: { hideLinkHrefIfSameAsText: true, ignoreHref: false } },
    ],
  });

/** `body` decoded as the content type says, cut at `maxChars`; `cutShort` when the bytes already were. */
export const pageText = (
  contentType: string,
  body: string,
  maxChars: number,
  cutShort: boolean,
): PageText => {
  const type = contentType.trim() === "" ? "text/plain" : contentType;
  if (!TEXTUAL.test(type))
    return { kind: "unreadable", reason: `the page is ${type.split(";")[0]}, not text` };
  const text = (HTML.test(type) ? htmlToText(body) : body).replace(BLANK_LINES, "\n\n").trim();
  return {
    kind: "text",
    text: text.slice(0, maxChars),
    truncated: cutShort || text.length > maxChars,
  };
};
