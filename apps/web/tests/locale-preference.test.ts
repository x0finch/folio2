import { registry as connectorRegistry } from "@folio/connectors";
import { describe, expect, it } from "vitest";
import { pickLocale } from "@/lib/core/locale";
import { LOCALE_INIT_SCRIPT } from "@/lib/i18n/locale-preference";
import { messages } from "@/lib/i18n/messages";

function runScript(stored: string | null, language: string | undefined, storageThrows = false) {
  const html = { lang: "" };
  const localStorage = {
    getItem: (key: string) => {
      if (storageThrows) throw new Error("SecurityError");
      return key === "folio_locale" ? stored : null;
    },
  };
  new Function("localStorage", "navigator", "document", LOCALE_INIT_SCRIPT)(
    localStorage,
    { language },
    { documentElement: html },
  );
  return html.lang;
}

const CASES: [stored: string | null, language: string | undefined][] = [
  [null, "zh-CN"],
  [null, "ZH-tw"],
  [null, "fr-FR"],
  [null, ""],
  [null, undefined],
  ["zh", "en-US"],
  ["en", "zh-CN"],
  ["bogus", "zh-CN"],
  ["", "zh-HK"],
];

describe("LOCALE_INIT_SCRIPT", () => {
  it.each(CASES)("stored=%j, navigator.language=%j: same answer as pickLocale", (stored, lang) => {
    expect(runScript(stored, lang)).toBe(pickLocale(stored, lang));
  });

  it("localStorage unreadable (private mode): still decides by browser language, no throw", () => {
    expect(runScript("en", "zh-CN", true)).toBe("zh");
    expect(runScript("zh", "en-US", true)).toBe("en");
  });
});

describe("pickLocale", () => {
  it("prefers a valid stored choice", () => {
    expect(pickLocale("zh", "en-US,en")).toBe("zh");
    expect(pickLocale("en", "zh-CN")).toBe("en");
  });
  it("falls back to the browser language when no/invalid choice", () => {
    expect(pickLocale(undefined, "zh-CN,zh;q=0.9,en;q=0.8")).toBe("zh");
    expect(pickLocale("bogus", "zh")).toBe("zh");
    expect(pickLocale(undefined, "en-US")).toBe("en");
    expect(pickLocale(null, "zh-TW")).toBe("zh");
  });
  it("defaults to en", () => {
    expect(pickLocale(undefined, undefined)).toBe("en");
    expect(pickLocale(null, "")).toBe("en");
  });
});

// Keys are checked by the type (`zh: Messages`); these catch what a type can't: a Chinese entry
// left in English, and a credential label the form translates with no entry at all.
describe("the Chinese messages", () => {
  const flat = (tree: object, prefix = ""): [string, string][] =>
    Object.entries(tree).flatMap(([key, value]) =>
      typeof value === "object" && value !== null
        ? flat(value, `${prefix}${key}.`)
        : [[`${prefix}${key}`, String(value)]],
    );
  // Proper nouns and symbols, the same in both.
  const SAME_IN_BOTH = new Set([
    "Settings.keySet",
    "Inputs.Taproot",
    "Overview.defiTab",
    "Assistant.fileKilobytes",
  ]);

  it("leave no English sentence or word untranslated", () => {
    const zh = new Map(flat(messages.zh));
    const untranslated = flat(messages.en).filter(
      ([key, text]) => zh.get(key) === text && /[a-z]{3}/i.test(text) && !SAME_IN_BOTH.has(key),
    );
    expect(untranslated).toEqual([]);
  });

  it("name every credential field a connector asks for", () => {
    const inputs = messages.zh.Inputs as Record<string, string>;
    const labels = [...connectorRegistry.values()].flatMap((m) =>
      m.account.creds.flatMap((c) => [c.label, ...(c.desc ? [c.desc] : [])]),
    );
    expect(labels.filter((label) => inputs[label] === undefined)).toEqual([]);
  });
});
