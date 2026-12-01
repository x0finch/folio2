import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, buildConnector, type Dispatcher } from "undici";

// Refuses to connect to private networks, for requests whose destination a user chose (a custom
// source, a logo URL). The check sits in the connection itself: on the literal address, or on what
// the name resolved to for this very socket. So it holds for every redirect hop, and a name that
// answers differently on a second lookup (DNS rebinding) gains nothing: there is no second lookup.

/** Loopback, RFC 1918, CGNAT, link-local, unique-local, and the ranges that are never a public host. */
const PRIVATE_RANGES = {
  ipv4: [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "224.0.0.0/4",
    "240.0.0.0/4",
  ],
  ipv6: ["::/128", "::1/128", "fc00::/7", "fe80::/10", "ff00::/8"],
} as const;

const blocked = new BlockList();
for (const family of ["ipv4", "ipv6"] as const) {
  for (const range of PRIVATE_RANGES[family]) {
    const [network, prefix] = range.split("/");
    blocked.addSubnet(network, Number(prefix), family);
  }
}

// `::ffff:10.0.0.1` reaches the IPv4 host; BlockList only applies the IPv4 rules to the dotted form.
const IPV4_MAPPED = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;

/** True for an address no public service lives on. Anything that is not an IP literal is private too. */
export const isPrivateAddress = (address: string): boolean => {
  const mapped = IPV4_MAPPED.exec(address)?.[1];
  if (mapped) return blocked.check(mapped, "ipv4");
  const family = isIP(address);
  if (family === 0) return true;
  return blocked.check(address, family === 4 ? "ipv4" : "ipv6");
};

const REFUSAL = "PrivateAddressError";

const refusal = (host: string): Error =>
  Object.assign(new Error(`${host} is on a private network`), { name: REFUSAL });

/** Whether a failed request was stopped by the guard (possibly wrapped, as `fetch` does). */
export const isPrivateAddressRefusal = (error: unknown): boolean => {
  for (let at = error, depth = 0; at instanceof Error && depth < 5; at = at.cause, depth++) {
    if (at.name === REFUSAL) return true;
  }
  return false;
};

/** Comma-separated hostnames (or IP literals), as written in deployment config. */
const hostSet = (allowHosts: string | undefined): ReadonlySet<string> =>
  new Set(
    (allowHosts ?? "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );

// The socket connects to exactly the addresses returned here. One private answer refuses them all:
// a name that mixes public and private records is not a public host.
const guardedLookup =
  (allow: ReadonlySet<string>, resolve: LookupFunction): LookupFunction =>
  (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, resolved) => {
      const addresses = Array.isArray(resolved) ? resolved : [];
      if (error || addresses.length === 0) {
        callback(error ?? new Error(`${hostname} did not resolve`), "", 0);
        return;
      }
      if (
        !allow.has(hostname.toLowerCase()) &&
        addresses.some((a) => isPrivateAddress(a.address))
      ) {
        callback(refusal(hostname), "", 0);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };

/** An undici dispatcher that only connects to public addresses, except for `allowHosts`. `lookup` is injectable for tests. */
export function createOutboundGuard(options: {
  readonly allowHosts?: string;
  readonly lookup?: LookupFunction;
}): Dispatcher {
  const allow = hostSet(options.allowHosts);
  const connect = buildConnector({ lookup: guardedLookup(allow, options.lookup ?? dnsLookup) });
  return new Agent({
    connect: (target, callback) => {
      // A literal address never goes through `lookup`.
      const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      if (isIP(host) !== 0 && !allow.has(host) && isPrivateAddress(host)) {
        callback(refusal(host), null);
        return;
      }
      connect(target, callback);
    },
  });
}

// One guard per allowlist for the life of the process: an Agent owns a connection pool.
const guards = new Map<string, Dispatcher>();

export const guardedDispatcher = (allowHosts?: string): Dispatcher => {
  const key = allowHosts ?? "";
  let guard = guards.get(key);
  if (!guard) {
    guard = createOutboundGuard({ allowHosts });
    guards.set(key, guard);
  }
  return guard;
};

/**
 * `fetch` through the guard: every connection it opens, redirects included, is checked.
 * Calls the global `fetch` at call time, so a test's spy still sees the request.
 */
export const guardedFetch =
  (allowHosts?: string): typeof globalThis.fetch =>
  (input, init) =>
    fetch(input, { ...init, dispatcher: guardedDispatcher(allowHosts) } as RequestInit);
