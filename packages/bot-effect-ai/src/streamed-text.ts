const TEXT_KEY = "text";
const WHITESPACE = new Set([" ", "\n", "\r", "\t"]);
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};
const UNICODE_ESCAPE_LENGTH = 6;
const HEX4 = /^[0-9a-fA-F]{4}$/;

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

interface Read {
  readonly value: string;
  /** The index after the closing quote; absent while the string is still arriving. */
  readonly end: number | undefined;
}

const skipWhitespace = (json: string, from: number): number => {
  let at = from;
  while (at < json.length && WHITESPACE.has(json[at] as string)) at += 1;
  return at;
};

/** The `\uXXXX` unit at `at`, or undefined when it is not one or not all here yet. */
const unicodeEscapeAt = (json: string, at: number): number | undefined => {
  if (json[at] !== "\\" || json[at + 1] !== "u") return undefined;
  const hex = json.slice(at + 2, at + UNICODE_ESCAPE_LENGTH);
  return HEX4.test(hex) ? Number.parseInt(hex, 16) : undefined;
};

/** Whether what follows a high surrogate could still turn out to be its low half. */
const mayStillPair = (json: string, at: number): boolean => {
  const rest = json.slice(at, at + UNICODE_ESCAPE_LENGTH);
  if (rest.length === UNICODE_ESCAPE_LENGTH) return false;
  return /^(\\(u[0-9a-fA-F]{0,3})?)?$/.test(rest);
};

/**
 * Decodes the JSON string that opens at `open` as far as it has arrived, stopping before an
 * escape or a surrogate pair whose other half is not here yet.
 */
const readString = (json: string, open: number): Read => {
  let value = "";
  let at = open + 1;
  while (at < json.length) {
    const char = json[at] as string;
    if (char === '"') return { value, end: at + 1 };
    if (char !== "\\") {
      if (isHighSurrogate(char.charCodeAt(0)) && at + 1 === json.length) break;
      value += char;
      at += 1;
      continue;
    }
    const escaped = json[at + 1];
    if (escaped === undefined) break;
    if (escaped !== "u") {
      value += SIMPLE_ESCAPES[escaped] ?? escaped;
      at += 2;
      continue;
    }
    const unit = unicodeEscapeAt(json, at);
    if (unit === undefined) {
      if (json.length < at + UNICODE_ESCAPE_LENGTH) break;
      // Not hex: the arguments will not parse, and the run says so itself.
      value += escaped;
      at += 2;
      continue;
    }
    const next = at + UNICODE_ESCAPE_LENGTH;
    if (!isHighSurrogate(unit)) {
      value += String.fromCharCode(unit);
      at = next;
      continue;
    }
    const low = unicodeEscapeAt(json, next);
    if (low !== undefined && isLowSurrogate(low)) {
      value += String.fromCharCode(unit, low);
      at = next + UNICODE_ESCAPE_LENGTH;
      continue;
    }
    if (mayStillPair(json, next)) break;
    value += String.fromCharCode(unit);
    at = next;
  }
  return { value, end: undefined };
};

/** The index after the value that starts at `from`, or undefined while it is still arriving. */
const skipValue = (json: string, from: number): number | undefined => {
  if (json[from] === '"') return readString(json, from).end;
  let depth = 0;
  let at = from;
  while (at < json.length) {
    const char = json[at] as string;
    if (char === '"') {
      const { end } = readString(json, at);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      if (depth === 0) return at;
      depth -= 1;
      if (depth === 0) return at + 1;
    } else if (char === "," && depth === 0) return at;
    at += 1;
  }
  return undefined;
};

/**
 * What a JSON object's top-level `text` string holds so far, given the object as far as it has
 * been written. Empty until that value starts, and whenever it is not a string.
 */
export const streamedText = (json: string): string => {
  let at = skipWhitespace(json, 0);
  if (json[at] !== "{") return "";
  at += 1;
  while (true) {
    at = skipWhitespace(json, at);
    if (json[at] === ",") {
      at += 1;
      continue;
    }
    if (json[at] !== '"') return "";
    const key = readString(json, at);
    if (key.end === undefined) return "";
    at = skipWhitespace(json, key.end);
    if (json[at] !== ":") return "";
    at = skipWhitespace(json, at + 1);
    if (key.value === TEXT_KEY) return json[at] === '"' ? readString(json, at).value : "";
    const after = skipValue(json, at);
    if (after === undefined) return "";
    at = after;
  }
};
