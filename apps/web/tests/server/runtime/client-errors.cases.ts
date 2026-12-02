import { AsyncLocalStorage } from "node:async_hooks";
import { InvalidInput, NotFound } from "@folio/db";
import {
  UpstreamAuthError,
  UpstreamRateLimitError,
  UpstreamRefusedError,
} from "@folio/upstream-basic";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { Effect } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { InputError, inputFailureOf } from "@/lib/core/input-error";
import { type AppError, INTERNAL_ERROR_MESSAGE, prettyCauseOf } from "@/lib/server/errors";
import { runEffect } from "@/lib/server/runtime";
import { serverFn } from "@/lib/server/server-fn";

describe("runtime/client-errors", () => {
  // What a failed server fn hands the framework, which serializes every own property of it to the
  // browser: only a message written for the user, or the generic one with a reference that the
  // server log repeats next to the full cause.

  const USER = "client-errors-user";
  const SECRET = "sk-live-0123456789abcdef";

  const records: LogRecord[] = [];
  beforeAll(async () => {
    await configure({
      sinks: { mem: (r) => void records.push(r) },
      loggers: [{ category: ["folio"], sinks: ["mem"], lowestLevel: "debug" }],
      contextLocalStorage: new AsyncLocalStorage(),
      reset: true,
    });
  });
  afterAll(async () => {
    await reset();
  });
  beforeEach(() => {
    records.length = 0;
  });

  const rejectionOf = async (body: () => Effect.Effect<never, AppError>): Promise<Error> => {
    const handler = serverFn("failingHandler")(function* (_: undefined) {
      return yield* body();
    });
    return runEffect(handler)({ data: undefined, context: { userId: USER } }).then(
      () => {
        throw new Error("expected the server fn to fail");
      },
      (error: Error) => error,
    );
  };

  const internalLogs = () => records.filter((r) => r.rawMessage === "internal error");

  describe("what a failed server fn sends to the browser", () => {
    it("a defect with a database error's text: the generic message and a ref, nothing else", async () => {
      const error = await rejectionOf(() =>
        Effect.die(new Error(`Failed query: select * from accounts\nparams: ${SECRET}`)),
      );

      expect(error.message).toMatch(
        new RegExp(`^${INTERNAL_ERROR_MESSAGE} \\(ref [0-9a-f]{8}\\)$`),
      );
      expect(Object.getOwnPropertyNames(error)).toEqual(["message"]);
      expect(JSON.stringify(error)).not.toContain(SECRET);
    });

    it("the full cause stays in the server log, under the ref the client was given", async () => {
      const error = await rejectionOf(() => Effect.die(new Error(`params: ${SECRET}`)));

      const ref = error.message.match(/ref ([0-9a-f]{8})/)?.[1];
      const [log] = internalLogs();
      expect(log?.properties.ref).toBe(ref);
      expect(String(log?.properties.cause)).toContain(SECRET);
      expect(String(log?.properties.cause)).toContain("failingHandler");
      expect(prettyCauseOf(error)).toContain(`[ref ${ref}]`);
    });

    it("a typed failure no handler should surface is treated like a defect", async () => {
      // The types already keep it out of a handler's `E`; the cast stands for one that slips through.
      const error = await rejectionOf(
        () =>
          Effect.fail(new Error(`connect ECONNREFUSED ${SECRET}`)) as Effect.Effect<
            never,
            AppError
          >,
      );

      expect(error.message).toContain(INTERNAL_ERROR_MESSAGE);
      expect(error.message).not.toContain(SECRET);
      expect(internalLogs()).toHaveLength(1);

      // A tag alone (a driver's or a library's tagged error) doesn't make a message user-facing.
      const tagged = await rejectionOf(
        () =>
          Effect.fail(
            Object.assign(new Error(`Failed query: ${SECRET}`), { _tag: "SqlError" }),
          ) as Effect.Effect<never, AppError>,
      );
      expect(tagged.message).toContain(INTERNAL_ERROR_MESSAGE);
      expect(tagged.message).not.toContain(SECRET);
    });

    it("InvalidInput: its message reaches the form as is", async () => {
      const error = await rejectionOf(() =>
        Effect.fail(new InvalidInput({ what: "credentials", why: "address: not a valid address" })),
      );

      expect(error.message).toBe("credentials: address: not a valid address");
      expect(Object.getOwnPropertyNames(error)).toEqual(["message"]);
      expect(internalLogs()).toEqual([]);
    });

    it("InvalidInput with a code: an InputError carrying code, field and params, nothing else", async () => {
      const error = await rejectionOf(() =>
        Effect.fail(
          new InvalidInput({
            what: "credentials",
            why: "address: bad",
            code: "invalid",
            field: "address",
            params: { fieldLabel: "EVM Address" },
          }),
        ),
      );

      expect(error).toBeInstanceOf(InputError);
      expect(inputFailureOf(error)).toEqual({
        code: "invalid",
        field: "address",
        params: { fieldLabel: "EVM Address" },
      });
      expect(Object.getOwnPropertyNames(error).sort()).toEqual(
        ["code", "field", "message", "name", "params"].sort(),
      );
    });

    it("NotFound: its message reaches the client", async () => {
      const error = await rejectionOf(() =>
        Effect.fail(new NotFound({ entity: "account", id: "a-1" })),
      );

      expect(error.message).toBe("account not found: a-1");
    });

    it("an upstream error: the upstream's name, what went wrong and the status, never its path or cause", async () => {
      const address = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
      const error = await rejectionOf(() =>
        Effect.fail(
          new UpstreamRefusedError({
            upstream: "blockbook",
            where: `/api/v2/address/${address}`,
            status: 400,
            cause: `token=${SECRET}`,
          }),
        ),
      );

      expect(error.message).toBe("Blockbook refused the request (400)");
      expect(Object.getOwnPropertyNames(error)).toEqual(["message"]);
      expect(JSON.stringify(error)).not.toContain(address);
    });

    it("an upstream the user can act on gets its own sentence: rejected keys, rate limits", async () => {
      const auth = await rejectionOf(() =>
        Effect.fail(new UpstreamAuthError({ upstream: "okx", where: "/api/v5/account/balance" })),
      );
      expect(auth.message).toBe("OKX rejected the credentials");

      const limited = await rejectionOf(() =>
        Effect.fail(new UpstreamRateLimitError({ upstream: "okx", where: "/x", status: 429 })),
      );
      expect(limited.message).toBe("Rate limited by OKX, try again shortly (429)");
    });
  });
});
