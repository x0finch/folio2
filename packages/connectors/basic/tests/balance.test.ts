import { describe, expect, it } from "vitest";
import { Balance } from "../src/balance";
import { Note, NoteRow } from "../src/note";

describe("Balance discriminated union: runtime parse", () => {
  it("rejects unknown kinds, including the retired utxo", () => {
    expect(() =>
      Balance.parse({ kind: "manual", symbol: "X", tokenRef: "x/y", amount: 1, value: 1 }),
    ).toThrow();
    expect(() =>
      Balance.parse({ kind: "perp", symbol: "X", tokenRef: "x/y", amount: 1, value: 1 }),
    ).toThrow();
    expect(() =>
      Balance.parse({ kind: "utxo", symbol: "BTC", tokenRef: "x/y", amount: 0.5, value: 30000 }),
    ).toThrow();
  });

  it("rejects defi without meta", () => {
    expect(() =>
      Balance.parse({ kind: "defi", symbol: "X", tokenRef: "x/y", amount: 1, value: 1 }),
    ).toThrow();
  });

  it("rejects perp_position missing required meta fields", () => {
    expect(() =>
      Balance.parse({
        kind: "perp_position",
        symbol: "X",
        tokenRef: "hyperliquid/issued:X",
        amount: 1,
        value: 0,
        meta: { side: "long" },
      }),
    ).toThrow();
  });
});

describe("Note contract", () => {
  it("content as a row list; icon is an optional 5-value enum", () => {
    const s = Note.parse({
      title: "Locked",
      icon: "warning",
      content: [{ label: "BTC", value: 0.5, unit: "BTC" }],
    });
    expect(s.title).toBe("Locked");
    expect(s.icon).toBe("warning");
    expect(Array.isArray(s.content)).toBe(true);
  });

  it("content as plain text", () => {
    const s = Note.parse({ title: "Note", content: "all funds available" });
    expect(s.content).toBe("all funds available");
  });

  it("row value is number or text; unit/href optional", () => {
    const numeric = NoteRow.parse({ label: "amt", value: 1.25, unit: "ETH" });
    expect(numeric.value).toBe(1.25);
    const textual = NoteRow.parse({ label: "addr", value: "bc1q…", href: "https://x/y" });
    expect(textual.href).toBe("https://x/y");
    expect(NoteRow.parse({ label: "only" }).value).toBeUndefined();
  });
});
