import { createServer, type Server } from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { Effect, Schema } from "effect";
import type { Dispatcher } from "undici";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeRequester } from "../../src/runtime/http";
import { FolioHttpClient } from "../../src/runtime/http-client";
import {
  createOutboundGuard,
  guardedFetch,
  isPrivateAddress,
  isPrivateAddressRefusal,
} from "../../src/runtime/outbound-guard";

// Real sockets against two local servers: `inside` stands for a service on the private network and
// counts what reaches it; `front` is the allow-listed host an attacker controls, which redirects.
// Names resolve through an injected lookup, so nothing here depends on real DNS.

let inside: Server;
let front: Server;
let insideHits = 0;
let insidePort = 0;
let frontPort = 0;

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

const RECORDS: Record<string, string> = {
  "front.test": "127.0.0.1",
  "inside.test": "127.0.0.1",
  "lan.test": "192.168.1.20",
  "mixed.test": "93.184.216.34",
};

// Answers from the table; `mixed.test` also carries a private record next to its public one.
const tableLookup: LookupFunction = (hostname, _options, callback) => {
  const address = RECORDS[hostname];
  if (!address) return callback(new Error(`ENOTFOUND ${hostname}`), "", 0);
  const all = [{ address, family: 4 }];
  if (hostname === "mixed.test") all.push({ address: "10.0.0.7", family: 4 });
  callback(null, all);
};

const guard = (allowHosts?: string): Dispatcher =>
  createOutboundGuard({ allowHosts, lookup: tableLookup });

const get = (url: string, dispatcher: Dispatcher): Promise<Response> =>
  fetch(url, { dispatcher } as RequestInit);

const refusedBy = async (request: Promise<Response>): Promise<boolean> =>
  request.then(
    () => false,
    (error: unknown) => isPrivateAddressRefusal(error),
  );

beforeAll(async () => {
  inside = createServer((_req, res) => {
    insideHits++;
    res.end("secret");
  });
  insidePort = await listen(inside);
  front = createServer((req, res) => {
    const to = new URL(req.url ?? "/", "http://front.test").searchParams.get("to");
    if (to) {
      res.writeHead(302, { location: to }).end();
      return;
    }
    res.end("ok");
  });
  frontPort = await listen(front);
});

afterAll(async () => {
  await Promise.all([inside, front].map((s) => new Promise((done) => s.close(done))));
});

describe("isPrivateAddress", () => {
  it.each([
    "127.0.0.1",
    "127.255.255.254",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.255",
    "0.0.0.0",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "not-an-ip",
  ])("%s is private", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each([
    "8.8.8.8",
    "93.184.216.34",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "2606:4700:4700::1111",
    "::ffff:8.8.8.8",
  ])("%s is public", (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });
});

describe("outbound guard", () => {
  it("literal private addresses are refused before any connection, IPv4 and IPv6", async () => {
    const before = insideHits;
    expect(await refusedBy(get(`http://127.0.0.1:${insidePort}/`, guard()))).toBe(true);
    expect(await refusedBy(get(`http://[::1]:${insidePort}/`, guard()))).toBe(true);
    expect(await refusedBy(get("http://169.254.169.254/latest/meta-data", guard()))).toBe(true);
    expect(await refusedBy(get("http://10.0.0.1/", guard()))).toBe(true);
    expect(await refusedBy(get("http://[::ffff:127.0.0.1]/", guard()))).toBe(true);
    expect(insideHits).toBe(before);
  });

  it("a name that resolves to a private address is refused, whatever the name looks like", async () => {
    const before = insideHits;
    expect(await refusedBy(get(`http://inside.test:${insidePort}/`, guard()))).toBe(true);
    expect(await refusedBy(get("http://lan.test/", guard()))).toBe(true);
    expect(insideHits).toBe(before);
  });

  it("one private record among public ones refuses the name: the socket could have picked it", async () => {
    expect(await refusedBy(get("http://mixed.test/", guard()))).toBe(true);
  });

  it("an allow-listed host is reached even though its address is private", async () => {
    const res = await get(`http://front.test:${frontPort}/`, guard("Front.Test, other.example"));
    expect(await res.text()).toBe("ok");
  });

  it("a redirect to a private address is refused: to a literal, and to a name resolving to one", async () => {
    const before = insideHits;
    const allowFront = guard("front.test");
    for (const target of [
      `http://127.0.0.1:${insidePort}/`,
      `http://inside.test:${insidePort}/`,
      `http://[::1]:${insidePort}/`,
    ]) {
      const hop = `http://front.test:${frontPort}/?to=${encodeURIComponent(target)}`;
      expect(await refusedBy(get(hop, allowFront))).toBe(true);
    }
    expect(insideHits).toBe(before);
  });

  it("the allowlist names hosts, not addresses: another name on the same address stays refused", async () => {
    const before = insideHits;
    expect(await refusedBy(get(`http://inside.test:${insidePort}/`, guard("front.test")))).toBe(
      true,
    );
    expect(insideHits).toBe(before);
  });

  it("guardedFetch with the real resolver refuses localhost", async () => {
    const before = insideHits;
    expect(await refusedBy(guardedFetch()(`http://localhost:${insidePort}/`))).toBe(true);
    expect(insideHits).toBe(before);
  });
});

describe("a requester with guardAddresses", () => {
  it("fails as refused, not as a retryable transport fault, and nothing reaches the host", async () => {
    const before = insideHits;
    const request = makeRequester({
      baseUrl: `http://127.0.0.1:${insidePort}`,
      upstream: "probe",
      refuseRedirects: true,
      guardAddresses: {},
    });
    const error = await Effect.runPromise(
      Effect.flip(request("/v1/balances", Schema.Unknown).pipe(Effect.provide(FolioHttpClient))),
    );
    expect(error._tag).toBe("UpstreamRefusedError");
    expect(error.cause).toBe("private address");
    expect(insideHits).toBe(before);
  });

  it("without the guard the same request goes through (fixed upstreams may sit behind a local override)", async () => {
    const request = makeRequester({ baseUrl: `http://127.0.0.1:${frontPort}`, upstream: "probe" });
    const exit = await Effect.runPromiseExit(
      request("/", Schema.Unknown).pipe(Effect.provide(FolioHttpClient)),
    );
    // The body is not JSON, which is beside the point: the server answered.
    expect(JSON.stringify(exit)).toContain("UpstreamParseError");
  });
});
