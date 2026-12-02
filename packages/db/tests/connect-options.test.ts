import { afterEach, describe, expect, it, vi } from "vitest";

// What the pool asks the server for: per-statement and idle-in-transaction limits so a stuck query or
// caller can't hold a connection and its locks forever, bounded connect and close, idle connections
// recycled, and prepared statements switchable for transaction-mode poolers. The migrator lifts the
// statement limit only.

const made = vi.hoisted(() => [] as { url: string; options: Record<string, unknown> }[]);
const ended = vi.hoisted(() => [] as unknown[]);

vi.mock("postgres", () => ({
  default: (url: string, options: Record<string, unknown>) => {
    made.push({ url, options });
    return {
      options: { parsers: {}, serializers: {} },
      end: async (endOptions: unknown) => {
        ended.push(endOptions);
      },
    };
  },
}));

const {
  connectPostgres,
  IDLE_IN_TRANSACTION_TIMEOUT_MS,
  isStartupParameterRefusal,
  STATEMENT_TIMEOUT_MS,
} = await import("../src/connect");

afterEach(() => {
  made.length = 0;
  ended.length = 0;
});

describe("connectPostgres", () => {
  it("serving pool: statement and idle-in-transaction limits, bounded connect, idle recycling, prepared on", () => {
    connectPostgres("postgres://folio@db/folio", { max: 5 });
    const [options] = made.map((m) => m.options);
    expect(options).toMatchObject({
      max: 5,
      prepare: true,
      connection: {
        statement_timeout: STATEMENT_TIMEOUT_MS,
        idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
      },
    });
    expect(options?.idle_timeout).toBeGreaterThan(0);
    expect(options?.connect_timeout).toBeGreaterThan(0);
  });

  it("migrator: statementTimeoutMs 0 lifts only the statement limit; prepare follows the option", () => {
    connectPostgres("postgres://folio@db/folio", { max: 1, statementTimeoutMs: 0, prepare: false });
    expect(made[0]?.options).toMatchObject({
      prepare: false,
      connection: {
        statement_timeout: 0,
        idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_TIMEOUT_MS,
      },
    });
  });

  it("sessionTimeouts false sends no session settings, for a pooler that refuses them", () => {
    connectPostgres("postgres://folio@pooler/folio", { sessionTimeouts: false });
    expect(made[0]?.options.connection).toEqual({});
  });

  it("PgBouncer's refusal of a start-up parameter is recognised; other connect failures are not", () => {
    // PgBouncer's wording, as postgres.js surfaces it when `ignore_startup_parameters` lacks the key.
    expect(
      isStartupParameterRefusal(new Error("unsupported startup parameter: statement_timeout")),
    ).toBe(true);
    expect(
      isStartupParameterRefusal(new Error('password authentication failed for user "folio"')),
    ).toBe(false);
    expect(isStartupParameterRefusal("unsupported startup parameter: statement_timeout")).toBe(
      false,
    );
  });

  it("close is bounded: queries still running are cut after a timeout instead of waited on forever", async () => {
    await connectPostgres("postgres://folio@db/folio").close();
    expect(ended).toHaveLength(1);
    expect((ended[0] as { timeout?: number }).timeout).toBeGreaterThan(0);
  });
});
