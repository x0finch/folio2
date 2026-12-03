// The bot's words shaped for each channel: escaped HTML for email, pieces Telegram will take. Pure.

/** Telegram refuses a longer message. */
const TELEGRAM_MAX_CHARS = 4_096;
const SUBJECT_MAX_CHARS = 78;

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** Inline marks on already-escaped text: code first, so nothing inside it is read as a mark. */
const inline = (escaped: string): string =>
  escaped
    .split(/(`[^`]+`)/)
    .map((part) =>
      part.startsWith("`") && part.endsWith("`") && part.length > 2
        ? `<code>${part.slice(1, -1)}</code>`
        : part
            .replace(
              /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
              (_match, label: string, url: string) => `<a href="${url}">${label}</a>`,
            )
            .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
            .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>"),
    )
    .join("");

const BULLET = /^\s*[-*]\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;
const HEADING = /^#{1,6}\s+/;

/**
 * A minimal rendering of the light markdown the bot writes (paragraphs, headings, lists, bold,
 * italic, code, http links). Everything is escaped first, so no tag the bot wrote ever reaches it.
 */
export const markdownToHtml = (markdown: string): string => {
  const blocks = markdown
    .trim()
    .replaceAll("\r\n", "\n")
    .split(/\n{2,}/);
  return blocks
    .map((block) => {
      const lines = block.split("\n");
      if (lines.every((line) => BULLET.test(line)))
        return `<ul>${lines.map((line) => `<li>${inline(escapeHtml(line.replace(BULLET, "")))}</li>`).join("")}</ul>`;
      if (lines.every((line) => NUMBERED.test(line)))
        return `<ol>${lines.map((line) => `<li>${inline(escapeHtml(line.replace(NUMBERED, "")))}</li>`).join("")}</ol>`;
      if (lines.length === 1 && HEADING.test(block))
        return `<p><strong>${inline(escapeHtml(block.replace(HEADING, "")))}</strong></p>`;
      return `<p>${lines.map((line) => inline(escapeHtml(line))).join("<br>")}</p>`;
    })
    .join("\n");
};

/** The mail's subject: who it is from, and the start of what it says. */
export const emailSubject = (text: string, from: string): string => {
  const first =
    text
      .split("\n")
      .map((line) => line.replace(HEADING, "").replaceAll("*", "").trim())
      .find((line) => line !== "") ?? "";
  const room = SUBJECT_MAX_CHARS - from.length - 2;
  const cut = first.length > room ? `${first.slice(0, room - 1).trimEnd()}…` : first;
  return cut === "" ? from : `${from}: ${cut}`;
};

/** The text in pieces of at most `max` characters, cut at a paragraph or line break when one is near. */
export const splitText = (text: string, max = TELEGRAM_MAX_CHARS): ReadonlyArray<string> => {
  const pieces: Array<string> = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const at = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"));
    const cut = at > max / 2 ? at : max;
    pieces.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== "") pieces.push(rest);
  return pieces;
};
