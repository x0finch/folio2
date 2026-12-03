import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignedOutError } from "@/lib/core/signed-out";
import {
  POLL_INTERVAL,
  pollWhilePending,
  RETRY,
  refetchUntil,
  shouldRetry,
  withRetry,
} from "@/lib/queries/constants";
import { getRouter } from "@/router";

afterEach(() => {
  vi.useRealTimers();
});

describe("withRetry", () => {
  const never = () => false;

  it("retries after a failure, returns once it succeeds", async () => {
    vi.useFakeTimers();
    const call = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue("ok");
    const result = withRetry(call, never);
    await vi.advanceTimersByTimeAsync(RETRY.delay(0));
    await expect(result).resolves.toBe("ok");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("keeps failing: retries to the limit then throws, never loops forever", async () => {
    vi.useFakeTimers();
    const call = vi.fn().mockRejectedValue(new Error("boom"));
    const result = withRetry(call, never).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(result).resolves.toBe("boom");
    expect(call).toHaveBeenCalledTimes(RETRY.attempts + 1);
  });

  it("stops after cancellation: the loop must be stoppable when navigation is discarded", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const call = vi.fn().mockRejectedValue(new Error("boom"));
    const result = withRetry(call, never, RETRY.forever, controller.signal).catch(() => "stopped");
    await vi.advanceTimersByTimeAsync(RETRY.delay(0));
    const before = call.mock.calls.length;
    controller.abort();
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(result).resolves.toBe("stopped");
    expect(call).toHaveBeenCalledTimes(before);
  });
});

function asBrowser<T>(body: () => T): T {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
  try {
    return body();
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

describe("shouldRetry", () => {
  it("in the browser retries until the attempt limit", () => {
    asBrowser(() => {
      expect(shouldRetry(0, new Error("boom"))).toBe(true);
      expect(shouldRetry(RETRY.attempts, new Error("boom"))).toBe(false);
      expect(shouldRetry(999, new Error("boom"), RETRY.forever)).toBe(true);
    });
  });

  it("on the server never retries, so a server request is not dragged out for half a minute", () => {
    expect(shouldRetry(0, new Error("boom"), RETRY.forever)).toBe(false);
  });

  it("the app's query client uses it: a failed read retries in the browser, never on the server", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const queryClient = getRouter().options.context.queryClient;
    const failsTwice = () => {
      let calls = 0;
      return vi.fn(async () => {
        calls += 1;
        if (calls < 3) throw new Error("down");
        return "ok";
      });
    };

    const onServer = failsTwice();
    const server = queryClient
      .fetchQuery({ queryKey: ["probe-server"], queryFn: onServer })
      .catch(() => "failed");
    await vi.runAllTimersAsync();
    expect(await server).toBe("failed");
    expect(onServer).toHaveBeenCalledTimes(1);

    vi.stubGlobal("window", {});
    try {
      const browser = queryClient.fetchQuery({
        queryKey: ["probe-browser"],
        queryFn: failsTwice(),
      });
      await vi.runAllTimersAsync();
      expect(await browser).toBe("ok");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("signed out elsewhere: a read is not retried, and the tab goes to sign-in once", async () => {
    vi.useFakeTimers();
    const router = getRouter();
    const navigate = vi.spyOn(router, "navigate").mockResolvedValue(undefined);
    const queryClient = router.options.context.queryClient;
    const signedOut = vi.fn().mockRejectedValue(new SignedOutError());

    vi.stubGlobal("window", {});
    try {
      const reads = ["a", "b"].map((key) =>
        queryClient
          .fetchQuery({ queryKey: ["probe-signed-out", key], queryFn: signedOut })
          .catch((e: unknown) => e),
      );
      await vi.runAllTimersAsync();
      for (const read of reads) expect(await read).toBeInstanceOf(SignedOutError);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(signedOut).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ to: "/login" });
  });

  it("redirects (expired session must go to the login page) are not retried as failures", () => {
    const redirectLike = Object.assign(new Response(null, { status: 307 }), { options: {} });
    asBrowser(() => {
      expect(shouldRetry(0, redirectLike, RETRY.forever)).toBe(false);
    });
  });

  it("control flow (expired session must go to the login page) is rethrown as is, not retried as a failure", async () => {
    const redirect = { isRedirect: true };
    const call = vi.fn().mockRejectedValue(redirect);
    await expect(withRetry(call, (e) => e === redirect)).rejects.toBe(redirect);
    expect(call).toHaveBeenCalledTimes(1);
  });
});

const runToEnd = async <T>(p: Promise<T>) => {
  await vi.runAllTimersAsync();
  return p;
};

describe("refetchUntil", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("backs off until the condition holds", async () => {
    const refetch = vi.fn().mockResolvedValueOnce("a").mockResolvedValueOnce("b");
    const out = await runToEnd(refetchUntil(refetch, (p: string) => p.includes("b")));
    expect(out).toBe("b");
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it("returns the last result when the condition never holds", async () => {
    const refetch = vi.fn().mockResolvedValue("nope");
    const out = await runToEnd(refetchUntil(refetch, (p: string) => p.includes("b")));
    expect(out).toBe("nope");
    expect(refetch).toHaveBeenCalledTimes(5);
  });
});

const query = (pending: boolean, dataUpdateCount = 1) => ({
  state: { dataUpdateCount, data: pending ? { pending: true as const } : {} },
});

describe("pollWhilePending", () => {
  it("does not poll when not pending", () => {
    expect(pollWhilePending(query(false), false)).toBe(false);
  });

  it("exponential backoff while pending, gives up after eight tries", () => {
    const q = { state: { dataUpdateCount: 1, data: { pending: true as const } } };
    expect(pollWhilePending(q, true)).toBe(POLL_INTERVAL.pending);
    q.state.dataUpdateCount = 2;
    expect(pollWhilePending(q, true)).toBe(2 * POLL_INTERVAL.pending);
    for (let n = 3; n <= 8; n++) {
      q.state.dataUpdateCount = n;
      expect(pollWhilePending(q, true)).not.toBe(false);
    }
    q.state.dataUpdateCount = 9;
    expect(pollWhilePending(q, true)).toBe(false);
  });

  // Must be the same query object: counts live in a WeakMap keyed by the query instance.
  it("counting restarts after pending clears", () => {
    const q = query(true, 1);
    expect(pollWhilePending(q, true)).toBe(POLL_INTERVAL.pending);
    q.state.dataUpdateCount = 5;
    expect(pollWhilePending(q, true)).not.toBe(POLL_INTERVAL.pending); // already backed off
    q.state.dataUpdateCount = 6;
    expect(pollWhilePending(q, false)).toBe(false);
    q.state.dataUpdateCount = 7;
    expect(pollWhilePending(q, true)).toBe(POLL_INTERVAL.pending);
  });
});
