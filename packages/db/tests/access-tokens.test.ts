import { beforeEach, describe, expect, it } from "vitest";
import { forDomain, forGlobal, resetUser } from "./harness";

const tokens = forDomain((db) => db.accessTokens);
const global = forGlobal((db) => db.accessTokens);

const USER = "token-user";
const OTHER = "token-other";

beforeEach(async () => {
  await resetUser(USER);
  await resetUser(OTHER);
});

const token = (id: string, tokenHash: string) => ({
  id,
  name: `app ${id}`,
  tokenHash,
  last4: "abcd",
  createdAt: 1,
});

describe("access tokens", () => {
  it("a token names its owner by hash, records its use, and is gone once revoked", async () => {
    await tokens(USER).create(token("t1", "hash-a"));
    await tokens(OTHER).create(token("t1", "hash-b"));

    expect(await global().use("hash-a", 50)).toBe(USER);
    expect(await global().use("hash-b", 60)).toBe(OTHER);
    expect(await global().use("hash-unknown", 70)).toBeUndefined();
    expect(await tokens(USER).list()).toEqual([
      { id: "t1", name: "app t1", last4: "abcd", createdAt: 1, lastUsedAt: 50 },
    ]);

    expect(await tokens(USER).revoke("t1")).toBe(true);
    expect(await tokens(USER).revoke("t1")).toBe(false);
    expect(await global().use("hash-a", 80)).toBeUndefined();
    expect(await global().use("hash-b", 90)).toBe(OTHER);
  });
});
