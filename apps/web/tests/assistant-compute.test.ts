import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { evaluate } from "@/lib/server/assistant/compute";

// The bot's calculator runs its code in a WebAssembly sandbox: the answer must be the arithmetic's,
// and nothing the code does may reach out of it or hold the process.

const NOW = Date.UTC(2026, 11, 3, 8);

const run = (code: string, input: unknown = { data: null, series: {} }) =>
  Effect.runPromise(Effect.result(evaluate(code, input, NOW)));

const value = async (code: string, input?: unknown) => {
  const outcome = await run(code, input);
  if (Result.isFailure(outcome)) throw new Error(outcome.failure.reason);
  return outcome.success;
};

const reason = async (code: string, input?: unknown) => {
  const outcome = await run(code, input);
  if (Result.isSuccess(outcome)) throw new Error("expected the code to fail");
  return outcome.failure.reason;
};

describe("compute", () => {
  it("averages a week of a series and ranks moves as worked by hand", async () => {
    // 40+44+41+52+60+55+50 = 342, / 7 = 48.857…
    const week = [40, 44, 41, 52, 60, 55, 50].map((v, i) => ({ t: i, value: v }));
    expect(
      await value(
        "const v = series.fg; return { avg: round(mean(v), 2), move: round(pctChange(v[0].value, v.at(-1).value), 2), top: data.sort((a, b) => b.pct - a.pct)[0].symbol, now: Date.now() };",
        {
          data: [
            { symbol: "ETH", pct: -3 },
            { symbol: "BTC", pct: 7.5 },
          ],
          series: { fg: week },
        },
      ),
    ).toEqual({ avg: 48.86, move: 25, top: "BTC", now: NOW });
    // Its own names may shadow a helper's.
    expect(await value("const sum = (xs) => xs.length; return sum([1, 2]) + mean([2, 4]);")).toBe(
      5,
    );
  });

  it("refuses randomness, a result that is not a finite number, and code that returns nothing", async () => {
    expect(await reason("return Math.random();")).toContain("Math.random is not available");
    expect(await reason("return { share: 1 / 0 };")).toContain("Infinity");
    expect(await reason("const x = 1;")).toContain("returned nothing");
    expect(await reason("return mean([]);")).toContain("mean of an empty list");
  });

  it("has no network, no modules and no process to reach", async () => {
    expect(
      await value(
        "return [typeof fetch, typeof require, typeof process, typeof XMLHttpRequest, typeof globalThis.os];",
      ),
    ).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined"]);
  });

  it("stops code that runs too long or takes too much memory, and an answer too large to read", async () => {
    expect(await reason("while (true) {}")).toMatch(/stopped after \d+ ms/);
    expect(await reason("return new Array(1e7).fill(0.5).length;")).toMatch(
      /stopped: more than \d+ MB of memory/,
    );
    expect(await reason("return 'x'.repeat(30000);")).toContain("more than 20000");
  });
});
