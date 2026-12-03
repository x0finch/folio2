import { beforeEach, describe, expect, it } from "vitest";
import { inputFailureOf } from "@/lib/core/input-error";
import { CreateAccountInput, handleCreateAccount } from "@/lib/server/accounts/create";
import { handleListAccounts } from "@/lib/server/accounts/list";
import { openCreds } from "@/lib/server/creds";
import { handleGetManualAccount } from "@/lib/server/manual-tokens/get-account";
import { countRows, db } from "../_kit/db";
import { fakeRegistry, validateFails } from "../_kit/fakes";
import { blockOutbound } from "../_kit/outbound";
import { call, callWithRegistry, callWithRegistryExit } from "../_kit/run";
import { freshUser, otherUser } from "../_kit/user";

describe("accounts/create", () => {
  // The only write path that touches both encryption and the network. Only `validate` is faked;
  // field specs stay real since they decide what gets encrypted.
  const USER = "h-acc-create";

  /** Raw stored creds (ciphertext), to assert secrets really are encrypted. */
  const rawCredsOf = async (userId: string, accountId: string) =>
    (await db(userId).accounts.getRawCreds(accountId)) ?? "";

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("createAccount", () => {
    it("on-chain address account → listed, creds complete, no secret plaintext returned", async () => {
      const { registry } = await fakeRegistry();

      const account = await callWithRegistry(
        USER,
        registry,
        handleCreateAccount({
          connectorId: "bitcoin",
          label: "冷钱包",
          values: { addressOrXpub: "bc1-测试地址" },
        }),
      );

      expect(account.label).toBe("冷钱包");
      const listed = await callWithRegistry(USER, registry, handleListAccounts());
      expect(listed).toHaveLength(1);
      expect(listed[0].needsCredentials).toBe(false);
      expect(JSON.stringify(listed[0].credsSafe)).toContain("bc1"); // public fields stay visible
    });

    it("CEX account → secret encrypted at rest, public/semi plaintext", async () => {
      // Asserts the stored row: semi apiKey readable, secret absent as plaintext yet decrypts back.
      const { registry } = await fakeRegistry();
      const values = { apiKey: "key-明文可见", secret: "secret-绝不可见" };

      const account = await callWithRegistry(
        USER,
        registry,
        handleCreateAccount({ connectorId: "binance", label: "币安", values }),
      );

      const raw = await rawCredsOf(USER, account.id);
      expect(raw).toContain("key-明文可见");
      expect(raw).not.toContain("secret-绝不可见");

      const specs = registry.specs.binance ?? [];
      const opened = await openCreds(specs, JSON.parse(raw), process.env.SECRETS_KEY as string);
      expect(opened.secret).toBe("secret-绝不可见");
    });

    it("manual account → token declaration and opening activity are both written", async () => {
      const { registry } = await fakeRegistry();

      const account = await callWithRegistry(
        USER,
        registry,
        handleCreateAccount({
          connectorId: "manual",
          label: "手记",
          values: { tokens: JSON.stringify([{ symbol: "BTC", unitPrice: 100, amount: 2 }]) },
        }),
      );

      expect(account.connectorId).toBe("manual");
      // `manual_activity` has no user_id column (owned via accountId), so count via the details.
      const detail = await callWithRegistry(
        USER,
        registry,
        handleGetManualAccount({ accountId: account.id }),
      );
      expect(detail.tokens).toHaveLength(1);
      expect(detail.tokens[0].amount).toBe(2);
      expect(detail.activities).toHaveLength(1);
      expect(detail.activities[0]).toMatchObject({ kind: "set", amount: 2, price: 100 });

      // No price given: nothing is stored, so the form shows an empty price rather than $0.
      const unpriced = await callWithRegistry(
        USER,
        registry,
        handleCreateAccount({
          connectorId: "manual",
          label: "手记2",
          values: { tokens: JSON.stringify([{ symbol: "GOLD", unitPrice: 0, amount: 2 }]) },
        }),
      );
      const unpricedDetail = await callWithRegistry(
        USER,
        registry,
        handleGetManualAccount({ accountId: unpriced.id }),
      );
      expect(unpricedDetail.activities[0]?.price).toBeNull();
      expect(unpricedDetail.tokens[0]?.unitPrice).toBeNull();
    });

    it("with portfolioId → filed under that portfolio, not the default", async () => {
      const { registry } = await fakeRegistry();
      const def = await db(USER).portfolios.ensureDefault();
      const target = await db(USER).portfolios.create({ name: "目标" });

      const account = await callWithRegistry(
        USER,
        registry,
        handleCreateAccount({
          connectorId: "bitcoin",
          label: "冷钱包",
          values: { addressOrXpub: "bc1-x" },
          portfolioId: target.id,
        }),
      );

      const links = await db(USER).portfolios.listMemberships();
      const where = links.find((l) => l.accountId === account.id)?.portfolioId;
      expect(where).toBe(target.id);
      expect(where).not.toBe(def.id);
    });

    it("bad address / fake key → probe fails, nothing written, message reaches the frontend", async () => {
      const { registry } = await fakeRegistry({ validate: validateFails("这个地址不对") });

      const shown = await callWithRegistry(
        USER,
        registry,
        handleCreateAccount({
          connectorId: "bitcoin",
          label: "冷钱包",
          values: { addressOrXpub: "垃圾" },
        }),
      ).catch((error: Error) => error.message);

      // What the add-account form renders: the reason, not the generic internal message.
      expect(shown).toBe("credentials: 这个地址不对");
      expect(await countRows("accounts", USER)).toBe(0);
      expect(await callWithRegistry(USER, registry, handleListAccounts())).toEqual([]);
    });

    it("malformed EVM address → the real shape gate names the field, nothing written", async () => {
      // Real registry: the connector's own validator must refuse before any probe or write.
      const shown = await call(
        USER,
        handleCreateAccount({
          connectorId: "evm",
          label: "热钱包",
          values: { address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA9604" },
        }),
      ).catch((error: Error) => error.message);

      expect(shown).toBe("credentials: address: expected 0x + 40 hex");
      expect(await countRows("accounts", USER)).toBe(0);
    });

    it("malformed field → the client error names the field and its label, for a sentence in the user's language", async () => {
      const caught = await call(
        USER,
        handleCreateAccount({ connectorId: "evm", label: "热钱包", values: { address: "0x12" } }),
      ).catch((error: unknown) => error);

      expect(inputFailureOf(caught)).toEqual({
        code: "invalid",
        field: "address",
        params: { fieldLabel: "EVM Address" },
      });
    });

    it("manual: a quantity of 0, below 0, not a number or absurd, or a negative price → refused naming the field, nothing written", async () => {
      const create = (amount: string, unitPrice = "60000") =>
        call(
          USER,
          handleCreateAccount({
            connectorId: "manual",
            label: "Amt",
            values: { tokens: JSON.stringify([{ symbol: "BTC", amount, unitPrice }]) },
          }),
        ).catch((error: unknown) => inputFailureOf(error));

      expect(await create("-1")).toEqual({ code: "negative", field: "amount" });
      expect(await create("0")).toEqual({ code: "notPositive", field: "amount" });
      expect(await create("0,5")).toEqual({ code: "comma", field: "amount" });
      expect(await create("abc")).toEqual({ code: "notNumber", field: "amount" });
      expect(await create("")).toEqual({ code: "required", field: "amount" });
      expect(await create("2000000000000000")).toEqual({ code: "tooLarge", field: "amount" });
      expect(await create("1", "-5")).toEqual({ code: "negative", field: "unitPrice" });
      expect(await countRows("accounts", USER)).toBe(0);
    });

    it("the same EVM address in another letter case, same portfolio → refused naming the account; another portfolio → allowed", async () => {
      const { registry } = await fakeRegistry();
      const address = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
      const add = (label: string, value: string, portfolioId?: string) =>
        callWithRegistry(
          USER,
          registry,
          handleCreateAccount({
            connectorId: "evm",
            label,
            values: { address: value },
            portfolioId,
          }),
        );
      await add("Main", address);

      const caught = await add("Main again", address.toLowerCase()).catch((e: unknown) => e);

      expect(inputFailureOf(caught)).toEqual({
        code: "duplicateAccount",
        params: { name: "Main" },
      });
      const other = await db(USER).portfolios.create({ name: "Elsewhere" });
      await add("Main elsewhere", address.toLowerCase(), other.id);
      expect(await countRows("accounts", USER)).toBe(2);
    });

    it("the same name twice in one portfolio (a double submit) → one account; another user or portfolio may reuse it", async () => {
      const { registry } = await fakeRegistry();
      const manual = (label: string, portfolioId?: string) =>
        handleCreateAccount({
          connectorId: "manual",
          label,
          values: { tokens: JSON.stringify([{ symbol: "BTC", unitPrice: 100, amount: 1 }]) },
          portfolioId,
        });
      await callWithRegistry(USER, registry, manual("Cold Storage"));

      const caught = await callWithRegistry(USER, registry, manual(" cold storage ")).catch(
        (e: unknown) => e,
      );

      expect(inputFailureOf(caught)).toMatchObject({ code: "duplicateName", field: "label" });
      expect(await countRows("accounts", USER)).toBe(1);
      const other = await db(USER).portfolios.create({ name: "Elsewhere" });
      await callWithRegistry(USER, registry, manual("Cold Storage", other.id));
      await callWithRegistry(otherUser(USER), registry, manual("Cold Storage"));
      expect(await countRows("accounts", USER)).toBe(2);
    });

    it("unknown connector id → refused as invalid input, nothing written", async () => {
      const shown = await call(
        USER,
        handleCreateAccount({ connectorId: "nope", label: "x", values: { address: "a" } }),
      ).catch((error: Error) => error.message);

      expect(shown).toBe("connector: unknown: nope");
      expect(await countRows("accounts", USER)).toBe(0);
    });

    it("empty optional field → treated as unset, not sealed", async () => {
      // A stored empty string would count as "filled" in `credsComplete` and sync would use an empty key.
      const { registry, validated } = await fakeRegistry();

      await callWithRegistry(
        USER,
        registry,
        handleCreateAccount({
          connectorId: "okx",
          label: "欧易",
          values: { apiKey: "k", secret: "s", passphrase: "" },
        }),
      );

      expect(validated[0]).not.toHaveProperty("passphrase");
    });

    it("someone else's portfolioId → not found, no account written anywhere, on-chain or manual", async () => {
      const { registry } = await fakeRegistry();
      const theirPf = await db(otherUser(USER)).portfolios.ensureDefault();
      const manualTokens = JSON.stringify([{ symbol: "BTC", amount: "1", unitPrice: "100" }]);

      for (const [connectorId, values] of [
        ["bitcoin", { addressOrXpub: "bc1-x" }],
        ["manual", { tokens: manualTokens }],
      ] as const) {
        const exit = await callWithRegistryExit(
          USER,
          registry,
          handleCreateAccount({ connectorId, label: "冷钱包", values, portfolioId: theirPf.id }),
        );
        expect(exit._tag === "Failure" && JSON.stringify(exit.cause)).toContain("db/NotFound");
      }

      expect(await db(otherUser(USER)).portfolios.listMemberships()).toEqual([]);
      expect(await countRows("accounts", USER)).toBe(0);
    });

    it("empty / whitespace label or empty connectorId → schema rejects", () => {
      expect(
        CreateAccountInput.safeParse({ connectorId: "bitcoin", label: "", values: {} }).success,
      ).toBe(false);
      expect(
        CreateAccountInput.safeParse({ connectorId: "bitcoin", label: "  ", values: {} }).success,
      ).toBe(false);
      expect(
        CreateAccountInput.safeParse({ connectorId: "", label: "x", values: {} }).success,
      ).toBe(false);
      // Names are capped at 80 characters.
      const named = (label: string) =>
        CreateAccountInput.safeParse({ connectorId: "manual", label, values: {} }).success;
      expect(named("x".repeat(80))).toBe(true);
      expect(named("x".repeat(81))).toBe(false);
      // A pasted key with a stray newline would be sealed as-is and fail every sync.
      expect(
        CreateAccountInput.parse({ connectorId: "okx", label: "x", values: { apiKey: " k\n" } })
          .values.apiKey,
      ).toBe("k");
    });
  });
});
