import { type CacheEntry, type CacheStore, Database, type DbRequest } from "@folio/db";
import { Effect, Layer, Option } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOGO_CACHE_MAX_BYTES,
  LOGO_CACHE_TTL_MS,
  LOGO_MAX_ENTRY_BYTES,
} from "@/lib/server/logos/byte-cache";
import { serveLogo } from "@/lib/server/logos/serve";
import { readDefiLogo, recordDefiLogos } from "@/lib/server/logos/store";
import { afterResponseSettled } from "@/lib/server/platform/after-response";
import { stubRequest } from "./oracle-stub";

// The byte cache lives for the process, so each case that looks at it uses an upstream URL of its own.
const settle = afterResponseSettled;

const resolving = (logo?: string) => async (): Promise<string | undefined> => logo;
const img = () =>
  new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { "content-type": "image/png" },
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("serveLogo", () => {
  it("upstream image: 200 + passthrough + cache-hit headers + nosniff", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(img());
    const res = await serveLogo(resolving("https://cgk/usdc.png"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=86400, stale-while-revalidate=2592000",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(String(spy.mock.calls[0][0])).toBe("https://cgk/usdc.png");
  });

  it("the origin fetch goes through the private-address guard", async () => {
    // A logo URL comes from an upstream or a user's source, so it may point into the private network.
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(img());
    await serveLogo(resolving("https://cgk/guarded.png"));
    const dispatcher = (spy.mock.calls[0][1] as { dispatcher?: unknown } | undefined)?.dispatcher;
    expect(dispatcher).toBeDefined();
    spy.mockRestore();

    const refused = await fetch("http://127.0.0.1:65000/", { dispatcher } as RequestInit).catch(
      (error: Error) => error,
    );
    expect(String((refused as Error).cause)).toMatch(/private network/);
  });

  it("upstream non-raster image (svg/html): downgraded to octet-stream + nosniff (blocks inline execution on our origin)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([1]), {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
      }),
    );
    const res = await serveLogo(resolving("https://cgk/x.svg"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("resolve yields no logo (cache miss / no image): 404 + short negative cache, upstream not hit", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const res = await serveLogo(resolving(undefined));
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(spy).not.toHaveBeenCalled();
  });

  it("upstream 404: 404 + short negative cache", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
    const res = await serveLogo(resolving("https://cgk/gone.png"));
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
  });

  it("upstream 5xx: 502 no-store (retryable)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));
    const res = await serveLogo(resolving("https://cgk/x.png"));
    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("network failure: 502 no-store", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
    const res = await serveLogo(resolving("https://cgk/x.png"));
    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("resolve throws: 404 negative cache (tolerant)", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const res = await serveLogo(async () => {
      throw new Error("store down");
    });
    expect(res.status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });

  it("data: raster image: 200 + decoded bytes + cache-hit headers + nosniff, upstream not hit", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    // "AQID" = base64 of [1,2,3]
    const res = await serveLogo(resolving("data:image/png;base64,AQID"), {
      private: true,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe(
      "private, max-age=86400, stale-while-revalidate=2592000",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(spy).not.toHaveBeenCalled();
  });

  it("data: non-raster (svg+xml): downgraded to octet-stream + nosniff (blocks inline execution on our origin)", async () => {
    // "<svg/>"
    const res = await serveLogo(resolving("data:image/svg+xml;base64,PHN2Zy8+"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("data: without base64 marker (percent-escaped): decodes text bytes", async () => {
    const res = await serveLogo(resolving("data:image/gif,%01%02"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/gif");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
  });

  it("data: without base64 and high bytes (invalid UTF-8 percent escapes): 404 fallback, no corrupt bytes emitted", async () => {
    const res = await serveLogo(resolving("data:image/png,%89PNG"));
    expect(res.status).toBe(404);
  });

  it("malformed data-URI (no comma): 404 negative cache", async () => {
    const res = await serveLogo(resolving("data:image/png;base64"));
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
  });

  it("data: bad base64 payload: 404 negative cache (decode failure treated as no image)", async () => {
    const res = await serveLogo(resolving("data:image/png;base64,@@@@"));
    expect(res.status).toBe(404);
  });
});

describe("serveLogo byte cache (keyed by upstream URL)", () => {
  it("second request for the same image: served from the process, upstream not hit; bytes and headers correct", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => img());
    const first = await serveLogo(resolving("https://cgk/twice.png"), { private: true });
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(first.headers.get("x-folio-logo-cache")).toBe("miss");
    await settle();

    const second = await serveLogo(resolving("https://cgk/twice.png"), { private: true });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(second.status).toBe(200);
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(second.headers.get("content-type")).toBe("image/png");
    expect(second.headers.get("x-content-type-options")).toBe("nosniff");
    expect(second.headers.get("cache-control")).toBe(
      "private, max-age=86400, stale-while-revalidate=2592000",
    );
    expect(second.headers.get("x-folio-logo-cache")).toBe("hit");
  });

  it("the key is the upstream URL alone: another caller, another privacy setting, same bytes; another query string, another entry", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => img());
    await serveLogo(resolving("https://cgk/keyed.png?size=large"), { private: true });
    await settle();

    const publicHit = await serveLogo(resolving("https://cgk/keyed.png?size=large"));
    expect(publicHit.headers.get("x-folio-logo-cache")).toBe("hit");
    // What was cached is bytes and a content type; the cache policy is this request's own.
    expect(publicHit.headers.get("cache-control")).toBe(
      "public, max-age=86400, stale-while-revalidate=2592000",
    );
    const other = await serveLogo(resolving("https://cgk/keyed.png?size=small"));
    expect(other.headers.get("x-folio-logo-cache")).toBe("miss");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("an entry expires after its TTL: the next request goes to the origin again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => img());
    await serveLogo(resolving("https://cgk/expiring.png"));
    await settle();

    vi.setSystemTime(Date.now() + LOGO_CACHE_TTL_MS - 1);
    expect(
      (await serveLogo(resolving("https://cgk/expiring.png"))).headers.get("x-folio-logo-cache"),
    ).toBe("hit");
    vi.setSystemTime(Date.now() + 1);
    expect(
      (await serveLogo(resolving("https://cgk/expiring.png"))).headers.get("x-folio-logo-cache"),
    ).toBe("miss");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("upstream 404 / 5xx / network failure: not cached, next request goes to origin again", async () => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error("network"))
      .mockImplementation(async () => img());
    for (const status of [404, 502, 502]) {
      const res = await serveLogo(resolving("https://cgk/flaky.png"));
      expect(res.status).toBe(status);
    }
    await settle();

    const ok = await serveLogo(resolving("https://cgk/flaky.png"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-folio-logo-cache")).toBe("miss");
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it("upstream 200 but not a raster image (svg): still downgraded and passed through, but not cached", async () => {
    const svg = () =>
      new Response(new Uint8Array([1]), {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
      });
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => svg());
    const res = await serveLogo(resolving("https://cgk/vector.svg"));
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    await settle();
    await serveLogo(resolving("https://cgk/vector.svg"));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("a body over the entry cap is served whole but not kept", async () => {
    const big = () =>
      new Response(new Uint8Array(LOGO_MAX_ENTRY_BYTES + 1), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => big());
    const res = await serveLogo(resolving("https://cgk/huge.png"));
    expect((await res.arrayBuffer()).byteLength).toBe(LOGO_MAX_ENTRY_BYTES + 1);
    await settle();
    await serveLogo(resolving("https://cgk/huge.png"));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("the cache is bounded: filling it past its byte budget drops the least recently used", async () => {
    const entry = LOGO_MAX_ENTRY_BYTES;
    const fits = Math.floor(LOGO_CACHE_MAX_BYTES / entry);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(new Uint8Array(entry), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    );
    const url = (i: number) => `https://cgk/fill-${i}.png`;
    for (let i = 0; i <= fits; i++) {
      await (await serveLogo(resolving(url(i)))).arrayBuffer();
      await settle();
    }
    const before = spy.mock.calls.length;
    // The newest is still there; the first one made room for it.
    expect((await serveLogo(resolving(url(fits)))).headers.get("x-folio-logo-cache")).toBe("hit");
    expect((await serveLogo(resolving(url(0)))).headers.get("x-folio-logo-cache")).toBe("miss");
    expect(spy.mock.calls.length).toBe(before + 1);
  });

  it("upstream body breaks mid-stream: nothing is cached, the next request goes to the origin", async () => {
    const broken = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 200, headers: { "content-type": "image/png" } },
      );
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => broken());
    const res = await serveLogo(resolving("https://cgk/broken.png"));
    expect(res.status).toBe(200);
    await res.arrayBuffer().catch(() => {});
    await settle();
    await serveLogo(resolving("https://cgk/broken.png"));
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

// DeFi protocol logo URLs: sync stores the URL already in balance meta into a per-user cache, the image
// endpoint reads it back. Pins the key (`defi-logo:<protocol>`) and that round trip.

const fakeCache = () => {
  const entries = new Map<string, unknown>();
  const store: CacheStore = {
    get: (key: string) =>
      Effect.sync(() =>
        entries.has(key)
          ? Option.some<CacheEntry>({ value: entries.get(key), stale: false })
          : Option.none(),
      ),
    getMany: (keys: readonly string[]) =>
      Effect.sync(() => {
        const out = new Map<string, CacheEntry>();
        for (const k of keys)
          if (entries.has(k)) out.set(k, { value: entries.get(k), stale: false });
        return out;
      }),
    put: (key: string, value: unknown) => Effect.sync(() => void entries.set(key, value)),
    putMany: (writes: readonly { key: string; value: unknown }[]) =>
      Effect.sync(() => {
        for (const w of writes) entries.set(w.key, w.value);
      }),
  };
  return { store, entries };
};

// Fill only `cache`: the code under test touches nothing else, and filling all would hide what it uses.
const run = <A>(cache: CacheStore, effect: Effect.Effect<A, never, Database | DbRequest>) =>
  Effect.runPromise(
    stubRequest(
      Effect.provide(effect, Layer.succeed(Database, { cache } as unknown as Database["Service"])),
    ),
  );

describe("DeFi protocol logo URLs", () => {
  it("records a batch → read back per protocol; key is `defi-logo:<protocol>`", async () => {
    const { store, entries } = fakeCache();
    await run(
      store,
      recordDefiLogos([
        { protocol: "aave", logo: "https://x/aave.png" },
        { protocol: "curve", logo: "https://x/curve.png" },
      ]),
    );

    expect([...entries.keys()].sort()).toEqual(["defi-logo:aave", "defi-logo:curve"]);
    expect(await run(store, readDefiLogo("aave"))).toEqual(Option.some("https://x/aave.png"));
  });

  it("same protocol takes the first with a logo; no logo → nothing written (no negative cache)", async () => {
    const { store, entries } = fakeCache();
    await run(
      store,
      recordDefiLogos([
        { protocol: "aave", logo: "https://x/first.png" },
        { protocol: "aave", logo: "https://x/second.png" },
        { protocol: "nologo", logo: "" },
      ]),
    );

    expect(await run(store, readDefiLogo("aave"))).toEqual(Option.some("https://x/first.png"));
    expect(entries.has("defi-logo:nologo")).toBe(false);
    expect(await run(store, readDefiLogo("nologo"))).toEqual(Option.none());
  });

  it("empty input writes nothing; a non-string cached value counts as missing (no bad value on screen)", async () => {
    const { store, entries } = fakeCache();
    await run(store, recordDefiLogos([]));
    expect(entries.size).toBe(0);

    await run(store, store.put("defi-logo:weird", { nope: 1 }, 1000));
    expect(await run(store, readDefiLogo("weird"))).toEqual(Option.none());
  });
});
