import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// "Money and quantities render through <Sensitive>" (CLAUDE.md): every place a component formats
// an amount must mask it, or hide balances leaks it. The check follows what a formatter produces:
// a formatter call or reference is fine inside <Sensitive>…</Sensitive>, as the shown branch of
// `hidden ? … : x`, handed on to a prop named like a formatter (whose receiver this checks too), or
// on a line marked `sensitive-ok: <why>` (the marker also covers the sibling lines below it). A
// marker only excuses what is not the user's money: its reason must name a price, or say "not
// money" (a value typed into a form is still money the user holds). Anywhere else inside a lowercase
// helper (`const text = usd(v)`, `const legText = (r) => …`), the helper becomes a formatter in
// turn and its own uses are checked; anywhere else it is reported.

const SRC = join(import.meta.dirname, "../src");

/** Formatters every file knows; `useDisplayValue()` results are found per file. */
const BASE_FORMATTERS = ["formatMoney", "formatNumber", "signedUsd", "format.number"];

/** Files that are the masking itself, with why their formatting is safe. */
const EXEMPT: Record<string, string> = {
  "components/amount-ticker.tsx": "renders a static <Sensitive> whenever balances are hidden",
};

const MARKER = /sensitive-ok:[^\n]*\b(?:prices?|not money)\b/;
const FORMATTER_PROP = /\b(?:formatMoney|formatNumber|signedUsd)=\{\s*$/;

interface Definition {
  name: string;
  start: number;
  end: number;
}

interface Finding {
  line: number;
  name: string;
}

/** Blanks comments, keeping offsets and newlines, so code-looking text in them is ignored. */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));

/** Index just past the first `;` back at bracket depth zero, or past the bracket that closes. */
const statementEnd = (code: string, from: number): number => {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") {
      depth--;
      if (depth < 0) return i;
    } else if (ch === ";" && depth === 0) return i + 1;
  }
  return code.length;
};

/** The body of `function name(…) … { … }`: from the keyword to its closing brace. */
const functionEnd = (code: string, from: number): number => {
  let i = code.indexOf("(", from);
  let depth = 0;
  for (; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")" && --depth === 0) break;
  }
  const open = code.indexOf("{", code.slice(i).search(/\)\s*(:[^{]*)?\{/) + i);
  depth = 0;
  for (let j = open; j < code.length; j++) {
    if (code[j] === "{") depth++;
    else if (code[j] === "}" && --depth === 0) return j + 1;
  }
  return code.length;
};

const definitionsOf = (code: string): Definition[] => [
  ...[...code.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)(?::[^;]*?)?\s*=(?![=>])/g)].map(
    (m) => ({
      name: m[1],
      start: m.index ?? 0,
      end: statementEnd(code, (m.index ?? 0) + m[0].length),
    }),
  ),
  ...[...code.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*[(<]/g)].map((m) => ({
    name: m[1],
    start: m.index ?? 0,
    end: functionEnd(code, m.index ?? 0),
  })),
];

/** [open, close) spans of every <Sensitive>…</Sensitive> element. */
const sensitiveSpans = (code: string): [number, number][] => {
  const spans: [number, number][] = [];
  const stack: number[] = [];
  for (const m of code.matchAll(/<(\/?)Sensitive\b[^>]*?(\/?)>/g)) {
    if (m[2]) continue;
    if (!m[1]) stack.push(m.index ?? 0);
    else {
      const open = stack.pop();
      if (open !== undefined) spans.push([open, (m.index ?? 0) + m[0].length]);
    }
  }
  return spans;
};

/** Index of the innermost bracket still open at `pos`, or -1. */
const openerAt = (code: string, pos: number): number => {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = code[i];
    if (ch === ")" || ch === "]" || ch === "}") depth++;
    else if (ch === "(" || ch === "[" || ch === "{") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
};

/** A declaration, or a destructured / shorthand name (`({ usd }: P)`, `const { a } =`). A bare
 * name in `={x}` (JSX attribute) or after `>` / `}` (JSX child) is rendered, so it is a use. */
const notAUse = (code: string, pos: number, name: string): boolean => {
  if (/\b(?:const|let|function)\s+$/.test(code.slice(Math.max(0, pos - 20), pos))) return true;
  if (!/^\s*[,}]/.test(code.slice(pos + name.length))) return false;
  const open = openerAt(code, pos);
  if (open < 0 || code[open] !== "{") return false;
  return !/(?:[\w-]=|[>}])$/.test(code.slice(Math.max(0, open - 40), open).trimEnd());
};

const escapeRegExp = (s: string) => s.replace(/[.$]/g, "\\$&");

function findUnmaskedAmounts(source: string): Finding[] {
  const code = stripComments(source.replace(/^import[\s\S]*?;$/gm, (m) => m.replace(/\S/g, " ")));
  const lines = source.split("\n");
  const lineOf = (pos: number) => source.slice(0, pos).split("\n").length;
  // A marker covers its own line and the sibling lines that follow it at the same indentation.
  const indent = (line: number) => (lines[line - 1] ?? "").search(/\S/);
  const marked = (line: number) => {
    const level = indent(line);
    for (let k = line; k >= 1 && indent(k) >= level; k--) {
      if (indent(k) === level && MARKER.test(lines[k - 1])) return true;
    }
    return false;
  };

  const definitions = definitionsOf(code);
  const spans = sensitiveSpans(code);
  const innermost = (pos: number) =>
    definitions.filter((d) => d.start <= pos && pos < d.end).sort((a, b) => b.start - a.start)[0];
  const masked = (pos: number) => {
    const before = code.slice(Math.max(0, pos - 120), pos);
    return (
      spans.some(([a, b]) => a <= pos && pos < b) ||
      /\bhidden\s*\?[^?:]*:\s*$/.test(before) ||
      // Handed to a prop named like a formatter: the receiver's uses of that name are checked too.
      FORMATTER_PROP.test(before)
    );
  };

  const formatters = new Set(BASE_FORMATTERS);
  for (const m of code.matchAll(/\b(?:const|let)\s+([\w$]+)\s*=\s*useDisplayValue\(\)/g)) {
    formatters.add(m[1]);
  }

  const findings: Finding[] = [];
  const queue = [...formatters];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    // A use, not a declaration, an object key, a type member, a JSX attribute name or shorthand.
    const use = new RegExp(
      `(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])(?!\\s*\\??:)(?!\\s*=[^=>])`,
      "g",
    );
    for (const m of code.matchAll(use)) {
      const pos = m.index ?? 0;
      if (notAUse(code, pos, name) || masked(pos)) continue;
      const line = lineOf(pos);
      if (marked(line)) continue;
      const owner = innermost(pos);
      if (owner && owner.name !== name && !/^[A-Z]/.test(owner.name)) {
        queue.push(owner.name);
        continue;
      }
      findings.push({ line, name });
    }
  }
  return findings;
}

const tsxFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });

/**
 * Free text the assistant wrote about its owner's money: no formatter marks it, so each place it
 * renders is named here and must sit inside <Sensitive>.
 */
const ASSISTANT_WORDS: ReadonlyArray<readonly [file: string, words: RegExp]> = [
  ["routes/_authed/-assistant/conversation.tsx", /<Sensitive[^>]*>\{item\.text\}/],
  ["routes/_authed/-assistant/run-line.tsx", /\{open \? text : shown\}/],
  ["routes/_authed/-assistant/pins-tab.tsx", /\{pin\.text\}/],
  ["routes/_authed/-home/assistant-pins.tsx", /\{pin\.text\}|t\("pins\.why"/],
];

/** Whether `pos` sits between a `<Sensitive` and its close. */
const insideSensitive = (source: string, pos: number): boolean =>
  source.lastIndexOf("<Sensitive", pos) > source.lastIndexOf("</Sensitive>", pos);

const unmaskedWords = (source: string, words: RegExp): number[] => {
  const all = new RegExp(words.source, "g");
  const found = [...source.matchAll(all)];
  if (found.length === 0) return [-1];
  return found.flatMap((m) => (insideSensitive(source, m.index ?? 0) ? [] : [m.index ?? 0]));
};

describe("the assistant's words render through <Sensitive>", () => {
  it.each(ASSISTANT_WORDS)("%s", (file, words) => {
    expect(unmaskedWords(readFileSync(join(SRC, file), "utf8"), words)).toEqual([]);
  });

  it("self-test: a bare use, or none at all, is caught", () => {
    expect(unmaskedWords("<Sensitive>{pin.text}</Sensitive>", /\{pin\.text\}/)).toEqual([]);
    expect(unmaskedWords("<p>{pin.text}</p>", /\{pin\.text\}/)).toEqual([3]);
    expect(unmaskedWords("<Sensitive>a</Sensitive><p>{pin.text}</p>", /\{pin\.text\}/)).toEqual([
      27,
    ]);
    expect(unmaskedWords("<p>renamed</p>", /\{pin\.text\}/)).toEqual([-1]);
  });
});

describe("amounts render through <Sensitive>", () => {
  it("scans the app's components", () => {
    const files = tsxFiles(SRC).map((f) => relative(SRC, f));
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain("components/manual-tokens-panel.tsx");
    // The assistant's words carry amounts as free text: its thread is pinned by assistant-page.
    expect(files).toContain("routes/_authed/-assistant/conversation.tsx");
  });

  it("every formatted amount in a component is masked, marked or exempt", () => {
    const offenders = tsxFiles(SRC).flatMap((path) => {
      const file = relative(SRC, path);
      if (EXEMPT[file]) return [];
      return findUnmaskedAmounts(readFileSync(path, "utf8")).map(
        (f) => `${file}:${f.line} ${f.name}`,
      );
    });
    expect(offenders).toEqual([]);
  });

  it("every exemption still names a file", () => {
    const files = new Set(tsxFiles(SRC).map((f) => relative(SRC, f)));
    expect(Object.keys(EXEMPT).filter((f) => !files.has(f))).toEqual([]);
  });

  describe("self-test", () => {
    const flagged = (src: string) => findUnmaskedAmounts(src).map((f) => f.name);

    it("a masked amount passes; the same amount bare is caught", () => {
      expect(
        flagged(
          "function A() {\n  const usd = useDisplayValue();\n  return <Sensitive>{usd(v)}</Sensitive>;\n}",
        ),
      ).toEqual([]);
      expect(
        flagged("function A() {\n  const usd = useDisplayValue();\n  return <b>{usd(v)}</b>;\n}"),
      ).toEqual(["usd"]);
      expect(flagged("function A() {\n  return <b>{formatNumber(q)} BTC</b>;\n}")).toEqual([
        "formatNumber",
      ]);
      expect(
        flagged('function A() {\n  return <b>{format.number(v, { style: "currency" })}</b>;\n}'),
      ).toEqual(["format.number"]);
    });

    it("an amount carried through a helper is followed to where it renders", () => {
      const viaConst =
        "function A() {\n  const text = formatNumber(q);\n  return <b>{text}</b>;\n}";
      expect(flagged(viaConst)).toEqual(["text"]);
      const masked =
        "function A() {\n  const text = formatNumber(q);\n  return <Sensitive>{text}</Sensitive>;\n}";
      expect(flagged(masked)).toEqual([]);
      const viaFn =
        "const legText = (r) => formatNumber(r.amount) + r.symbol;\nfunction A() {\n  return <b>{legText(r)}</b>;\n}";
      expect(flagged(viaFn)).toEqual(["legText"]);
    });

    it("a formatter handed to a chart is caught unless the hidden branch swaps it out", () => {
      const axis =
        "function C() {\n  const usd = useDisplayValue();\n  return <LineChart formatTick={usd} />;\n}";
      expect(flagged(axis)).toEqual(["usd"]);
      const swapped =
        "function C() {\n  const usd = useDisplayValue();\n  return <LineChart formatTick={hidden ? () => HIDDEN : usd} />;\n}";
      expect(flagged(swapped)).toEqual([]);
    });

    it("handing a formatter on to a prop named like one passes: the receiver is checked", () => {
      const injected =
        "function A() {\n  const fmt = useDisplayValue();\n  return <NoteView formatNumber={fmt} />;\n}";
      expect(flagged(injected)).toEqual([]);
      const receiver =
        "function NoteView({ formatNumber }: P) {\n  return <b>{formatNumber(1)}</b>;\n}";
      expect(flagged(receiver)).toEqual(["formatNumber"]);
    });

    it("a marker covers the sibling lines under it, not the code after its block", () => {
      const block = [
        "function P() {",
        "  const usd = useDisplayValue();",
        "  return (",
        "    <div>",
        "      {/* sensitive-ok: market prices */}",
        "      <Row value={usd(entry)} />",
        "      <Row value={usd(mark)} />",
        "    </div>",
        "    <b>{usd(balance)}</b>",
        "  );",
        "}",
      ].join("\n");
      expect(findUnmaskedAmounts(block)).toEqual([{ line: 9, name: "usd" }]);
    });

    it("a marker that names neither a price nor something that is not money excuses nothing", () => {
      const preview =
        "function F() {\n  return (\n    // sensitive-ok: previews the trade being typed into this form\n    <b>{format.number(amount * price)}</b>\n  );\n}";
      expect(flagged(preview)).toEqual(["format.number"]);
      const counted =
        "function F() {\n  // sensitive-ok: model tokens used today, not money\n  return <b>{formatNumber(tokens)}</b>;\n}";
      expect(flagged(counted)).toEqual([]);
    });

    it("a marked line passes; declarations, keys and type members are not uses", () => {
      const marked =
        "function P() {\n  const usd = useDisplayValue();\n  // sensitive-ok: a market price, not a balance\n  return <b>{usd(price)}</b>;\n}";
      expect(flagged(marked)).toEqual([]);
      const shapes =
        "interface P {\n  formatNumber?: (n: number) => string;\n}\nfunction V({ formatNumber }: P) {\n  return <X formatNumber={undefined} />;\n}";
      expect(flagged(shapes)).toEqual([]);
    });
  });
});
