import { Brain, BrainError, type BrainInput, MESSAGE, PRIVATE_RUN_SUMMARY, WAKE } from "@folio/bot";
import {
  DEFINE_SERIES,
  GOALS_KEY,
  GOALS_NAMESPACE,
  GOALS_SECTION_TITLE,
  MEMORY_SECTION_TITLE,
  OWNER_EDITS_NAMESPACE,
  OWNER_EDITS_SECTION_TITLE,
  PROFILE_SECTION_TITLE,
  PROPOSE_GOALS,
  READ_SKILL,
  RECORD_POINTS,
  REMEMBER,
  SECRET_REMOVED,
  SKILLS_SECTION_TITLE,
  WRITE_SKILL,
} from "@folio/bot/capabilities";
import { callTool, makeScriptedBrain, type Script, say } from "@folio/bot/testing";
import { ModelSource, parseModelRef } from "@folio/bot-effect-ai";
import { decrypt } from "@folio/connectors-basic";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { Effect, Layer, Option } from "effect";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPUTE } from "@/lib/server/assistant/compute";
import {
  handleAnswerApproval,
  handleGetConversation,
  handleGetTimeline,
  handlePauseAssistant,
  handleResumeAssistant,
  handleSendMessage,
  SendMessageInput,
} from "@/lib/server/assistant/conversation";
import type { ConversationItem } from "@/lib/server/assistant/conversation-view";
import { makeAssistantHost } from "@/lib/server/assistant/host";
import {
  handleGetModelKeys,
  handleRemoveModelKey,
  handleSaveModelKey,
} from "@/lib/server/assistant/keys";
import {
  handleAddMemory,
  handleClearMemories,
  handleDeleteMemory,
  handleGetMemory,
  handleSetGoals,
  handleSetProfile,
  handleUpdateMemory,
} from "@/lib/server/assistant/memory";
import { folioModelSourceLayer } from "@/lib/server/assistant/model-keys";
import { handleListModels, handleSetDefaultModel } from "@/lib/server/assistant/models";
import {
  handleDeleteSeries,
  handleGetSeries,
  handleGetSeriesPoints,
} from "@/lib/server/assistant/series";
import {
  handleGetAssistantSettings,
  handleGetAssistantStatus,
  handleSetAssistantCurrency,
  handleSetTimeZone,
  SetTimeZoneInput,
} from "@/lib/server/assistant/settings";
import {
  handleDeleteSkill,
  handleGetSkills,
  handleGetSkillVersions,
  handleRestoreSkill,
  handleSaveSkill,
  handleSetSkillEnabled,
} from "@/lib/server/assistant/skills";
import { postgresBotStore } from "@/lib/server/assistant/store";
import {
  handleGetTasks,
  handlePauseTask,
  handleRemoveTask,
  handleResumeTask,
  handleRunTask,
} from "@/lib/server/assistant/tasks";
import { HTTP_GET } from "@/lib/server/assistant/web";
import { WEB_SEARCH } from "@/lib/server/assistant/web-search";
import {
  assistantHost,
  attachAssistant,
  startAssistant,
  stopAssistant,
} from "@/lib/server/platform/assistant";
import { handleUpdateValuationSettings } from "@/lib/server/settings/valuation";
import { sql } from "../_kit/database";
import { db } from "../_kit/db";
import { dbFor } from "../_kit/db-effect";
import { clearJobs } from "../_kit/ledger";
import { json, stubOutbound } from "../_kit/outbound";
import { consumeJob, takeRoundJobs } from "../_kit/queue";
import { call, callExit, failureOf } from "../_kit/run";
import { seedAccount, seedManualAccount, seedSnapshot } from "../_kit/seed";
import { freshUser } from "../_kit/user";
import { enableAssistant } from "./_rig";

/** A thread item's words; a run line has none of its own. */
const textOf = (item: ConversationItem) => (item.kind === "run" ? null : item.text);

describe("assistant/assistant", () => {
  // The assistant wired into Folio, through the production host, store, model source and tools; only
  // the model is scripted, and the providers' HTTP is stubbed. What is asserted is what was stored,
  // what `ModelSource` resolved, and what the owner's server functions return.

  const ALICE = "assistant-alice";
  const BOB = "assistant-bob";
  const CAROL = "assistant-carol";

  const ANTHROPIC_KEY = "sk-ant-api03-alice-secret-9f3k";
  const OPENAI_KEY = "sk-proj-alice-secret-openai-77ab";
  const REJECTED_KEY = "sk-ant-api03-revoked-0000";
  const DEFAULT = "anthropic:claude-test";
  const PICKED = "anthropic:claude-picked";
  const OTHER_MODEL = "openai:gpt-5";

  // The providers, as far as listing models and checking keys go.
  const stubProviders = () =>
    stubOutbound([
      [
        "api.anthropic.com/v1/models",
        () =>
          json({
            data: [
              {
                id: "claude-test",
                display_name: "Claude Test",
                created_at: "2026-01-01T00:00:00Z",
              },
              {
                id: "claude-picked",
                display_name: "Claude Picked",
                created_at: "2026-02-01T00:00:00Z",
              },
            ],
            has_more: false,
          }),
      ],
      ["api.openai.com/v1/models", () => json({ data: [{ id: "gpt-5", created: 1 }] })],
    ]);

  // The anthropic stub refuses one key, as a provider does with a revoked one.
  const stubProvidersRefusing = (refused: string) => {
    const outbound = stubProviders();
    const stubbed = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      if (headers.get("x-api-key") === refused)
        return json({ error: { type: "authentication_error" } }, 401);
      return stubbed(input, init);
    }) as typeof fetch;
    return outbound;
  };

  interface Resolved {
    readonly owner: string;
    readonly kind: string;
    readonly provider: string;
    readonly model: string;
  }

  // A brain that asks the real `ModelSource` first, as the provider brain does, then runs the script.
  const resolved: Resolved[] = [];
  const scripted = makeScriptedBrain();
  const recordingBrain = Layer.effect(
    Brain,
    Effect.gen(function* () {
      const models = yield* ModelSource;
      return Brain.of({
        run: (input: BrainInput) =>
          Effect.gen(function* () {
            const requested =
              input.model === undefined
                ? undefined
                : Option.getOrUndefined(parseModelRef(input.model));
            const model = yield* models
              .resolve(input.owner, requested)
              .pipe(
                Effect.mapError(
                  (error) => new BrainError({ failure: "budget", detail: error.message }),
                ),
              );
            resolved.push({
              owner: input.owner,
              kind: input.trigger.kind,
              provider: model.provider,
              model: model.model,
            });
            return yield* scripted.service.run(input);
          }),
      });
    }),
  ).pipe(Layer.provide(folioModelSourceLayer));

  const tick = () => Effect.runPromise(assistantHost().tick);

  // A zone where it is around noon now, so the default quiet hours never hold an unprompted message.
  const NOON_HOURS = 12;
  const middayZone = (): string => {
    const offset = NOON_HOURS - new Date().getUTCHours();
    if (offset === 0) return "Etc/GMT";
    // POSIX-style names invert the sign: Etc/GMT-7 is UTC+7.
    return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
  };

  const logs: LogRecord[] = [];
  beforeAll(async () => {
    await configure({
      reset: true,
      sinks: { capture: (record: LogRecord) => logs.push(record) },
      loggers: [{ category: [], sinks: ["capture"], lowestLevel: "debug" }],
    });
  });
  afterAll(() => reset());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // The host ticks every owner in the database with a key and a default, so start from none.
  beforeEach(async () => {
    await sql("DELETE FROM model_keys");
    await sql("DELETE FROM assistant_settings");
    for (const user of [ALICE, BOB, CAROL]) await freshUser(user);
    resolved.length = 0;
    // A fresh host per case: a restarted process.
    attachAssistant(makeAssistantHost(recordingBrain));
  });

  /** Alice with an Anthropic key and the default model, as the UI would leave her. */
  const setUpAlice = async () => {
    stubProviders();
    await call(ALICE, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
    await call(ALICE, handleSetDefaultModel({ ref: DEFAULT }));
    await call(ALICE, handleSetTimeZone({ timeZone: middayZone() }));
  };

  const statusOf = (user: string) => call(user, handleGetAssistantStatus());

  describe("setting the assistant up", () => {
    it("is dormant without a key, needs a default with one, and is active with both", async () => {
      stubProviders();
      expect((await statusOf(ALICE)).state).toBe("dormant");
      const saved = await call(
        ALICE,
        handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }),
      );
      expect(saved).toMatchObject({ saved: true, ok: true, last4: "9f3k" });
      expect(await statusOf(ALICE)).toMatchObject({
        state: "needs-default",
        fix: "Choose a default model.",
      });

      const listed = await call(ALICE, handleListModels({}));
      expect(listed).toEqual([
        {
          provider: "anthropic",
          label: "Anthropic",
          ok: true,
          detail: null,
          models: [
            { ref: PICKED, id: "claude-picked", name: "Claude Picked", contextLength: null },
            { ref: DEFAULT, id: "claude-test", name: "Claude Test", contextLength: null },
          ],
        },
      ]);
      const unknown = await callExit(ALICE, handleSetDefaultModel({ ref: "anthropic:not-listed" }));
      expect(failureOf(unknown)?._tag).toBe("db/InvalidInput");

      await call(ALICE, handleSetDefaultModel({ ref: DEFAULT }));
      expect(await statusOf(ALICE)).toMatchObject({
        state: "active",
        defaultModel: DEFAULT,
        tokensToday: 0,
        dailyTokenBudget: 200_000,
      });
    });

    it("does not store a key the provider refuses, and lists models from the cache until asked", async () => {
      const outbound = stubProvidersRefusing(REJECTED_KEY);
      const refused = await call(
        ALICE,
        handleSaveModelKey({ provider: "anthropic", key: REJECTED_KEY }),
      );
      expect(refused).toMatchObject({
        saved: false,
        ok: false,
        detail: "authentication failed (HTTP 401)",
      });
      expect(await sql("SELECT * FROM model_keys WHERE user_id = ?", ALICE)).toEqual([]);

      await call(ALICE, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
      const before = outbound.calls.length;
      await call(ALICE, handleListModels({}));
      await call(ALICE, handleListModels({}));
      expect(outbound.calls.length - before).toBe(1);
      await call(ALICE, handleListModels({ refresh: true }));
      expect(outbound.calls.length - before).toBe(2);
    });

    it("stores a key it could not check while the provider is down, marked unchecked", async () => {
      stubOutbound([["api.anthropic.com/v1/models", () => json({}, 503)]]);
      const saved = await call(
        ALICE,
        handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }),
      );
      expect(saved).toEqual({
        provider: "anthropic",
        saved: true,
        ok: false,
        last4: "9f3k",
        detail: "provider unavailable (HTTP 503)",
      });
      const [shown] = await call(ALICE, handleGetModelKeys());
      expect(shown).toMatchObject({
        provider: "anthropic",
        set: true,
        ok: false,
        detail: "provider unavailable (HTTP 503)",
      });
    });

    it("shows a provider that is down beside the others, and asks it again on the next listing", async () => {
      let anthropicUp = false;
      stubOutbound([
        [
          "api.anthropic.com/v1/models",
          () =>
            anthropicUp
              ? json({
                  data: [
                    {
                      id: "claude-test",
                      display_name: "Claude Test",
                      created_at: "2026-01-01T00:00:00Z",
                    },
                  ],
                  has_more: false,
                })
              : json({}, 503),
        ],
        ["api.openai.com/v1/models", () => json({ data: [{ id: "gpt-5", created: 1 }] })],
      ]);
      await call(ALICE, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
      await call(ALICE, handleSaveModelKey({ provider: "openai", key: OPENAI_KEY }));
      expect(await call(ALICE, handleListModels({}))).toEqual([
        {
          provider: "anthropic",
          label: "Anthropic",
          ok: false,
          detail: "provider unavailable (HTTP 503)",
          models: [],
        },
        {
          provider: "openai",
          label: "OpenAI",
          ok: true,
          detail: null,
          models: [{ ref: OTHER_MODEL, id: "gpt-5", name: "GPT-5", contextLength: null }],
        },
      ]);
      anthropicUp = true;
      const [anthropic] = await call(ALICE, handleListModels({}));
      expect(anthropic).toMatchObject({ ok: true, models: [{ ref: DEFAULT }] });
    });
  });

  describe("a deployment's own provider origin", () => {
    it("checks keys and lists models there", async () => {
      vi.stubEnv("ANTHROPIC_BASE_URL", "http://gateway.test");
      try {
        const outbound = stubOutbound([
          [
            "gateway.test/v1/models",
            () =>
              json({
                data: [{ id: "claude-gw", display_name: "Claude GW", created_at: "2026-01-01" }],
                has_more: false,
              }),
          ],
        ]);
        await call(ALICE, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
        const listed = await call(ALICE, handleListModels({ refresh: true }));
        expect(listed[0]?.models.map((model) => model.ref)).toEqual(["anthropic:claude-gw"]);
        expect(outbound.calls.every((url) => url.startsWith("http://gateway.test/"))).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe("keys", () => {
    it("are stored sealed, shown only as set + last 4, and never logged", async () => {
      logs.length = 0;
      stubProviders();
      await call(ALICE, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
      await call(ALICE, handleSaveModelKey({ provider: "openai", key: OPENAI_KEY }));
      await call(ALICE, handleSetDefaultModel({ ref: DEFAULT }));
      scripted.script(say("Hello."));
      await tick();

      const [row] = await sql<{ sealed_key: string; last4: string }>(
        "SELECT sealed_key, last4 FROM model_keys WHERE user_id = ? AND provider = 'anthropic'",
        ALICE,
      );
      expect(row?.sealed_key).not.toContain(ANTHROPIC_KEY);
      expect(row?.last4).toBe("9f3k");
      expect(await decrypt(row?.sealed_key ?? "", process.env.SECRETS_KEY ?? "")).toBe(
        ANTHROPIC_KEY,
      );

      const shown = await call(ALICE, handleGetModelKeys());
      expect(shown.map((key) => [key.provider, key.set, key.last4, key.ok])).toEqual([
        ["anthropic", true, "9f3k", true],
        ["openai", true, "77ab", true],
        ["openrouter", false, null, null],
      ]);
      const everything = JSON.stringify([
        shown,
        await statusOf(ALICE),
        await call(ALICE, handleListModels({})),
      ]);
      for (const key of [ANTHROPIC_KEY, OPENAI_KEY]) {
        expect(everything).not.toContain(key);
        expect(
          JSON.stringify(logs.map((record) => [record.message, record.properties])),
        ).not.toContain(key);
      }
      expect(logs.length).toBeGreaterThan(0);
    });
  });

  describe("a conversation", () => {
    it("introduces itself as soon as it is set up, even at night, and the page waits for it", async () => {
      stubProviders();
      await call(ALICE, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
      await call(ALICE, handleSetDefaultModel({ ref: DEFAULT }));
      // A zone where it is three in the morning now: inside the default quiet hours.
      const ahead = (3 - new Date().getUTCHours() + 24) % 24;
      const offset = ahead > 12 ? ahead - 24 : ahead;
      await call(
        ALICE,
        handleSetTimeZone({
          timeZone:
            offset === 0 ? "Etc/GMT" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`,
        }),
      );
      expect(await call(ALICE, handleGetConversation({ limit: 50 }))).toMatchObject({
        items: [],
        running: true,
      });
      scripted.script(say("Hi, I am your Folio assistant."));
      await tick();
      const read = await call(ALICE, handleGetConversation({ limit: 50 }));
      expect(read.items.map((item) => [item.kind, textOf(item), item.status])).toEqual([
        ["message", "Hi, I am your Folio assistant.", "sent"],
      ]);
      expect(read).toMatchObject({ running: false, waiting: 0, delivering: false });
    });

    it("answers the owner's message, and it appears in the conversation in order", async () => {
      await setUpAlice();
      scripted.script(say("Hi, I am your Folio assistant."));
      await tick();
      scripted.script(say("You hold nothing yet."));
      const { id } = await call(ALICE, handleSendMessage({ text: "What do I hold?" }));
      const waiting = await call(ALICE, handleGetConversation({ limit: 50 }));
      expect(waiting).toMatchObject({ running: false, waiting: 1 });
      await tick();
      const read = await call(ALICE, handleGetConversation({ limit: 50 }));
      expect(read.items.map((item) => [item.kind, textOf(item), item.status])).toEqual([
        ["message", "Hi, I am your Folio assistant.", "sent"],
        ["letter", "What do I hold?", "done"],
        ["message", "You hold nothing yet.", "sent"],
      ]);
      expect(read.items[1]?.id).toBe(id);
      expect(read).toMatchObject({ running: false, waiting: 0, approvals: [] });
      expect((await call(ALICE, handleGetConversation({ limit: 1 }))).items).toHaveLength(1);
    });

    it("a provider that keeps failing: the letter says why and when it tries again, then that it gave up", async () => {
      await setUpAlice();
      scripted.script(say("Hi."));
      await tick();
      // As the provider brain words a 500: the kind of failure and the status, nothing the provider said.
      const down: Script = () =>
        Effect.fail(
          new BrainError({ failure: "retryable", detail: "provider unavailable (HTTP 500)" }),
        );
      scripted.script(down, down, down);
      const { id } = await call(ALICE, handleSendMessage({ text: "What do I hold?" }));
      const letterOf = async () => {
        const read = await call(ALICE, handleGetConversation({ limit: 50 }));
        expect(JSON.stringify(read)).not.toContain("HTTP 500");
        return read.items.find((item) => item.id === id);
      };
      const sentAt = Date.now();

      await tick();
      const retrying = await letterOf();
      expect(retrying).toMatchObject({
        status: "pending",
        failure: { cause: "unavailable", retryAt: expect.any(Number) },
      });
      expect(retrying?.kind === "letter" && (retrying.failure?.retryAt ?? 0) > sentAt).toBe(true);

      // The backoff, skipped: each retry is made due now.
      for (let attempt = 0; attempt < 2; attempt++) {
        await sql("UPDATE assistant_events SET due_at = 0 WHERE user_id = ? AND id = ?", ALICE, id);
        await tick();
      }
      expect(await letterOf()).toMatchObject({
        status: "dead",
        failure: { cause: "unavailable", retryAt: null },
      });
    });

    it("runs on the default model when it wakes itself, and on the picked model for a message", async () => {
      await setUpAlice();
      await tick();
      await call(ALICE, handleSendMessage({ text: "hi", model: PICKED }));
      await tick();
      const bot = await Effect.runPromise(assistantHost().bot(ALICE));
      await Effect.runPromise(
        bot.receive({ id: "wake-1", kind: WAKE, provenance: "self", text: "check" }),
      );
      await tick();
      expect(resolved.map((entry) => [entry.kind, `${entry.provider}:${entry.model}`])).toEqual([
        ["first-run", DEFAULT],
        ["message", PICKED],
        [WAKE, DEFAULT],
      ]);
    });

    it("answers a message at once while the host runs, without waiting for its next tick", async () => {
      await setUpAlice();
      scripted.script(say("Hello."), say("Right away."));
      // An hour between ticks: the first one runs at start, the next never within this test.
      startAssistant(makeAssistantHost(recordingBrain), 60 * 60_000);
      try {
        await vi.waitFor(async () =>
          expect((await call(ALICE, handleGetConversation({ limit: 50 }))).items).toHaveLength(1),
        );
        await call(ALICE, handleSendMessage({ text: "Quick question" }));
        await vi.waitFor(async () =>
          expect(
            (await call(ALICE, handleGetConversation({ limit: 50 }))).items.map((item) =>
              textOf(item),
            ),
          ).toEqual(["Hello.", "Quick question", "Right away."]),
        );
      } finally {
        await stopAssistant();
      }
    });

    it("refuses a blank message and a model that is not a model reference", () => {
      expect(SendMessageInput.safeParse({ text: "   " }).success).toBe(false);
      expect(SendMessageInput.safeParse({ text: "hi", model: "claude-test" }).success).toBe(false);
      expect(SendMessageInput.parse({ text: "  hi  ", model: PICKED })).toEqual({
        text: "hi",
        model: PICKED,
      });
    });

    // Shutdown cuts a brain call in flight; its event stays claimed, so the next start counts the attempt.
    it("stopping interrupts a brain call in flight and leaves its attempt counted", async () => {
      await enableAssistant(ALICE);
      let calls = 0;
      let interrupted = false;
      const hanging = Layer.succeed(
        Brain,
        Brain.of({
          run: () =>
            Effect.suspend(() => {
              calls += 1;
              return Effect.never;
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  interrupted = true;
                }),
              ),
            ),
        }),
      );
      startAssistant(makeAssistantHost(hanging), 60_000);
      await vi.waitFor(() => expect(calls).toBe(1));
      await stopAssistant();
      expect(interrupted).toBe(true);
      const [cut] = await sql<{ status: string; attempts: number; claimed_at: number | null }>(
        "SELECT status, attempts, claimed_at FROM assistant_events WHERE user_id = ? AND kind <> ?",
        ALICE,
        MESSAGE,
      );
      expect(cut).toMatchObject({ status: "pending", attempts: 1 });
      expect(cut?.claimed_at).not.toBeNull();
      expect(await sql("SELECT * FROM assistant_runs WHERE user_id = ?", ALICE)).toEqual([]);
    });

    it("reading the conversation and the timeline brings no assistant to life", async () => {
      expect(await call(CAROL, handleGetConversation({ limit: 50 }))).toMatchObject({ items: [] });
      expect(await call(CAROL, handleGetTimeline({ limit: 10 }))).toEqual([]);
      await tick();
      expect(resolved).toEqual([]);
      expect(await sql("SELECT * FROM assistant_events WHERE user_id = ?", CAROL)).toEqual([]);
    });

    it("refuses a message while the assistant cannot run", async () => {
      const exit = await callExit(ALICE, handleSendMessage({ text: "hi" }));
      expect(failureOf(exit)?._tag).toBe("db/InvalidInput");
      expect(await sql("SELECT * FROM assistant_events WHERE user_id = ?", ALICE)).toEqual([]);
    });
  });

  describe("when model access fails", () => {
    it("a removed key pauses it with what to fix, and saving a key resumes it", async () => {
      await setUpAlice();
      await call(ALICE, handleSaveModelKey({ provider: "openai", key: OPENAI_KEY }));
      await tick();
      await call(ALICE, handleSendMessage({ text: "still there?" }));
      await call(ALICE, handleRemoveModelKey({ provider: "anthropic" }));
      await tick();
      const status = await statusOf(ALICE);
      expect(status).toMatchObject({ state: "needs-key" });
      expect(status.fix).toContain("Anthropic");
      const notice = (await call(ALICE, handleGetConversation({ limit: 50 }))).items.at(-1);
      expect(notice).toMatchObject({ kind: "message", system: true });
      expect(notice && textOf(notice)).toContain("no API key for anthropic");

      scripted.script(say("Yes, I am back."));
      await call(ALICE, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
      expect((await statusOf(ALICE)).state).toBe("active");
      await tick();
      expect((await call(ALICE, handleGetConversation({ limit: 50 }))).items.at(-1)).toMatchObject({
        kind: "message",
        text: "Yes, I am back.",
      });
    });

    it("the provider refuses the key mid-use: Settings shows that key refused and since when, until a new key is saved", async () => {
      await setUpAlice();
      const refused: Script = () =>
        Effect.fail(
          new BrainError({ failure: "budget", detail: "authentication failed (HTTP 401)" }),
        );
      scripted.script(refused);
      const before = Date.now();
      await tick();
      expect((await statusOf(ALICE)).pausedBecause).toBe("authentication failed (HTTP 401)");

      const anthropic = async () =>
        (await call(ALICE, handleGetModelKeys())).find((k) => k.provider === "anthropic");
      const shown = await anthropic();
      expect(shown).toMatchObject({ refusedBecause: "authentication failed (HTTP 401)" });
      expect(shown?.refusedAt ?? 0).toBeGreaterThanOrEqual(before);
      // Only the key in use was refused.
      expect(
        (await call(ALICE, handleGetModelKeys())).filter((k) => k.refusedAt !== null),
      ).toHaveLength(1);

      await call(ALICE, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
      expect(await anthropic()).toMatchObject({ refusedAt: null, refusedBecause: null });
    });

    it("a stored key that no longer opens counts as no key: no models listed, and it pauses", async () => {
      await setUpAlice();
      await sql(
        "UPDATE model_keys SET sealed_key = 'sealed-under-an-old-secrets-key' WHERE user_id = ?",
        ALICE,
      );
      expect(await call(ALICE, handleListModels({ refresh: true }))).toEqual([]);
      await tick();
      expect(resolved).toEqual([]);
      expect(await statusOf(ALICE)).toMatchObject({ state: "paused" });
      expect((await statusOf(ALICE)).pausedBecause).toContain("no API key for anthropic");
    });

    it("a model the provider no longer has pauses it, and choosing another default resumes it", async () => {
      await setUpAlice();
      await call(ALICE, handleSaveModelKey({ provider: "openai", key: OPENAI_KEY }));
      const gone: Script = () =>
        Effect.fail(
          new BrainError({
            failure: "budget",
            detail:
              'the model "claude-test" does not exist or this key cannot use it (HTTP 404); pick another model',
          }),
        );
      scripted.script(gone);
      await tick();
      const paused = await statusOf(ALICE);
      expect(paused.state).toBe("paused");
      expect(paused.pausedBecause).toContain("pick another model");

      scripted.script(say("Hello from another model."));
      await call(ALICE, handleSetDefaultModel({ ref: OTHER_MODEL }));
      expect((await statusOf(ALICE)).state).toBe("active");
      await tick();
      expect(resolved.at(-1)).toMatchObject({ provider: "openai", model: "gpt-5" });
    });
  });

  describe("one assistant per user", () => {
    it("reads only its owner's portfolio", async () => {
      stubProviders();
      await seedManualAccount(ALICE, "Alice cold storage", {
        symbol: "BTC",
        unitPrice: 50_000,
        amount: 2,
      });
      await seedManualAccount(BOB, "Bob wallet", { symbol: "ETH", unitPrice: 3_000, amount: 10 });
      for (const user of [ALICE, BOB]) {
        await call(user, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
        await call(user, handleSetDefaultModel({ ref: DEFAULT }));
      }
      const seen = new Map<string, unknown>();
      const look: Script = (input) =>
        Effect.gen(function* () {
          seen.set(input.owner, {
            overview: yield* callTool(input, "get_overview"),
            holdings: yield* callTool(input, "get_holdings"),
            price: yield* callTool(input, "get_token_price", { token: "eth" }),
          });
          return { text: "", usage: { inputTokens: 0, outputTokens: 0 }, summary: "Looked." };
        });
      scripted.script(look, look);
      await tick();

      expect(seen.get(ALICE)).toMatchObject({
        overview: {
          net_worth_usd: 100_000,
          currency: { code: "USD", usd_per_unit: 1 },
        },
        holdings: {
          holdings: [{ symbol: "BTC", amount: 2, value_usd: 100_000, share_of_net_worth_pct: 100 }],
        },
        price: { query: "eth", matches: [] },
      });
      expect(seen.get(BOB)).toMatchObject({
        overview: { net_worth_usd: 30_000 },
        holdings: { holdings: [{ symbol: "ETH", amount: 10, value_usd: 30_000 }] },
        price: { matches: [{ symbol: "ETH" }] },
      });
      expect(JSON.stringify(seen.get(ALICE))).not.toContain("ETH");
      expect(JSON.stringify(seen.get(BOB))).not.toContain("BTC");
    });

    it("leaves archived accounts out, as the home page does", async () => {
      await setUpAlice();
      await seedManualAccount(ALICE, "Cold", { symbol: "BTC", unitPrice: 50_000, amount: 2 });
      const old = await seedManualAccount(ALICE, "Old", {
        symbol: "ETH",
        unitPrice: 3_000,
        amount: 10,
      });
      await db(ALICE).accounts.setArchived(old.id, true);
      const seen: unknown[] = [];
      scripted.script((input) =>
        Effect.gen(function* () {
          seen.push(yield* callTool(input, "get_overview"), yield* callTool(input, "get_holdings"));
          return { text: "", usage: { inputTokens: 0, outputTokens: 0 }, summary: "Looked." };
        }),
      );
      await tick();
      expect(seen).toMatchObject([
        { net_worth_usd: 100_000, accounts: 1 },
        { holdings: [{ symbol: "BTC", value_usd: 100_000 }], holdings_total: 1 },
      ]);
    });

    it("values holdings by the owner's valuation mode, as the home page does", async () => {
      await setUpAlice();
      const btc = await dbFor(ALICE).transfer.importToken({ symbol: "BTC", name: "Bitcoin" }, [
        { namer: "coingecko", localName: "issued:bitcoin" },
      ]);
      const exchange = await dbFor(ALICE).accounts.create({
        connectorId: "evm",
        platform: "evm:1",
        label: "Exchange",
        creds: JSON.stringify({ address: "0xexchange" }),
      });
      // The source priced 1 BTC at 100 when it synced; the market says 150 now.
      await dbFor(ALICE).snapshots.write(exchange.id, {
        takenAt: Date.now(),
        totalUsd: 100,
        balances: [
          {
            amount: 1,
            usdValue: 100,
            kind: "spot",
            platform: "evm:1",
            tokenId: btc,
            selfPrice: 100,
          },
        ],
      });
      await sql(
        "UPDATE tokens SET unit_price = 150, price_as_of = ? WHERE id = ?",
        Date.now(),
        btc,
      );
      await call(ALICE, handleUpdateValuationSettings({ mode: "source-first" }));
      const seen: unknown[] = [];
      scripted.script((input) =>
        Effect.gen(function* () {
          seen.push(yield* callTool(input, "get_overview"), yield* callTool(input, "get_holdings"));
          return { text: "", usage: { inputTokens: 0, outputTokens: 0 }, summary: "Looked." };
        }),
      );
      await tick();
      expect(seen).toMatchObject([
        { net_worth_usd: 150 },
        { holdings: [{ symbol: "BTC", amount: 1, value_usd: 150 }] },
      ]);
    });

    it("validates tool arguments", async () => {
      await setUpAlice();
      let result: unknown;
      scripted.script((input) =>
        Effect.map(callTool(input, "get_history", { range: "decade" }), (out) => {
          result = out;
          return { text: "", usage: { inputTokens: 0, outputTokens: 0 }, summary: "Tried." };
        }),
      );
      await tick();
      expect(result).toMatchObject({ failed: expect.stringContaining("invalid arguments") });
    });

    it("the host ticks only users with a key and a default model", async () => {
      await setUpAlice();
      await call(CAROL, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
      await tick();
      expect(resolved.map((entry) => entry.owner)).toEqual([ALICE]);
      expect(await sql("SELECT * FROM assistant_events WHERE user_id = ?", CAROL)).toEqual([]);
      await call(CAROL, handleSetDefaultModel({ ref: DEFAULT }));
      await tick();
      expect(resolved.map((entry) => entry.owner)).toEqual([ALICE, CAROL]);
    });
  });

  it("keeps the assistant's writes out of the portfolio's data version", async () => {
    await setUpAlice();
    const versionOf = async () =>
      (
        await sql<{ version: number }>(
          "SELECT version FROM user_data_version WHERE user_id = ?",
          ALICE,
        )
      )[0]?.version ?? 0;
    const before = await versionOf();
    scripted.script(say("Hello."));
    await tick();
    await call(ALICE, handleSendMessage({ text: "hi" }));
    await tick();
    expect(await versionOf()).toBe(before);
  });

  it("no tool it is offered changes the owner's Folio data", async () => {
    await setUpAlice();
    await seedManualAccount(ALICE, "Cold", { symbol: "BTC", unitPrice: 50_000, amount: 2 });
    const versionBefore = await sql(
      "SELECT version FROM user_data_version WHERE user_id = ?",
      ALICE,
    );
    let offered: string[] = [];
    scripted.script((input) =>
      Effect.gen(function* () {
        offered = input.tools.map((tool) => tool.name);
        for (const tool of input.tools) {
          yield* callTool(input, tool.name, {});
          yield* callTool(input, tool.name, { token: "btc", range: "all", limit: 5 });
        }
        return { text: "", usage: { inputTokens: 0, outputTokens: 0 }, summary: "Tried all." };
      }),
    );
    await tick();
    expect(offered).toEqual(
      expect.arrayContaining(["get_overview", "get_holdings", "get_history", "get_token_price"]),
    );
    expect(await sql("SELECT version FROM user_data_version WHERE user_id = ?", ALICE)).toEqual(
      versionBefore,
    );
  });

  it("never hands a key to the model", async () => {
    await setUpAlice();
    scripted.script(say("Hello."));
    await tick();
    const input = JSON.stringify(
      scripted.inputs.map(({ picture, trigger, tools }) => ({
        picture,
        trigger,
        tools: tools.map((tool) => tool.name),
      })),
    );
    expect(input).not.toContain(ANTHROPIC_KEY);
  });

  describe("the owner is in charge", () => {
    it("a pause the owner asked for holds through a key change, until they resume", async () => {
      await setUpAlice();
      scripted.script(say("Hello."));
      await tick();
      await call(ALICE, handlePauseAssistant());
      await call(ALICE, handleSendMessage({ text: "are you there?" }));
      await call(ALICE, handleSaveModelKey({ provider: "anthropic", key: ANTHROPIC_KEY }));
      await tick();
      expect(await statusOf(ALICE)).toMatchObject({
        state: "paused",
        pausedBecause: "paused by the owner",
      });
      expect(resolved).toHaveLength(1);
      scripted.script(say("Back."));
      await call(ALICE, handleResumeAssistant());
      await tick();
      expect((await statusOf(ALICE)).state).toBe("active");
      expect(
        (await call(ALICE, handleGetConversation({ limit: 50 }))).items.map(textOf).at(-1),
      ).toBe("Back.");
    });

    it("takes an answer to a request once, and shows its life as a timeline", async () => {
      await setUpAlice();
      scripted.script(say("", "I introduced myself."));
      await tick();
      expect(await call(ALICE, handleAnswerApproval({ id: "req-1", decision: "deny" }))).toEqual({
        result: "accepted",
      });
      expect(await call(ALICE, handleAnswerApproval({ id: "req-1", decision: "approve" }))).toEqual(
        {
          result: "duplicate",
        },
      );
      await tick();
      const timeline = await call(ALICE, handleGetTimeline({ limit: 10 }));
      expect(timeline.at(-1)).toMatchObject({ kind: "first-run", summary: "I introduced myself." });
      expect(await call(BOB, handleGetTimeline({ limit: 10 }))).toEqual([]);
    });

    it("shows a goal proposal as a request, and does what the owner answered", async () => {
      await setUpAlice();
      const goalsNow = async () =>
        (await Effect.runPromise(postgresBotStore().doc(ALICE, GOALS_NAMESPACE, GOALS_KEY)))?.body;
      const proposes =
        (text: string): Script =>
        (input) =>
          Effect.map(callTool(input, PROPOSE_GOALS, { text }), () => ({
            text: "",
            usage: { inputTokens: 0, outputTokens: 0 },
            summary: "Proposed goals.",
          }));
      const pendingRequest = async () => {
        const { approvals } = await call(ALICE, handleGetConversation({ limit: 50 }));
        expect(approvals).toMatchObject([{ tool: PROPOSE_GOALS }]);
        return approvals[0]?.id ?? "";
      };

      scripted.script(proposes("Hoard compute."));
      await tick();
      const declined = await pendingRequest();
      await call(ALICE, handleAnswerApproval({ id: declined, decision: "deny" }));
      await tick();
      expect((await call(ALICE, handleGetConversation({ limit: 50 }))).approvals).toEqual([]);
      expect(await goalsNow()).toBeUndefined();
      // The notice that asked now carries the decision, so the page can say what was decided and when.
      const noticeOf = async (request: string) =>
        (await call(ALICE, handleGetConversation({ limit: 50 }))).items.find(
          (item) => item.kind === "message" && item.text.includes(`Request id: ${request}`),
        );
      expect(await noticeOf(declined)).toMatchObject({
        system: true,
        approval: { id: declined, tool: PROPOSE_GOALS, status: "denied", ok: null },
      });

      scripted.script(proposes("Watch my BTC."));
      await call(ALICE, handleSendMessage({ text: "any ideas for goals?" }));
      await tick();
      const approved = await pendingRequest();
      expect(await noticeOf(approved)).toMatchObject({ approval: null });
      await call(ALICE, handleAnswerApproval({ id: approved, decision: "approve" }));
      await tick();
      expect(await goalsNow()).toBe("Watch my BTC.");
      expect(await noticeOf(approved)).toMatchObject({
        approval: { status: "approved", ok: true, decidedAt: expect.any(Number) },
      });
    });

    it("shows the tokens its runs spent today, the owner's today", async () => {
      await setUpAlice();
      // A zone whose date is not UTC's right now, so a day counted in UTC reads as another day.
      const LATE_UTC_HOURS = 10;
      const offDayZone = new Date().getUTCHours() >= LATE_UTC_HOURS ? "Etc/GMT-14" : "Etc/GMT+12";
      await call(ALICE, handleSetTimeZone({ timeZone: offDayZone }));
      scripted.script(
        say("Hello.", "", { inputTokens: 1_200, outputTokens: 300 }),
        say("Nothing yet.", "", { inputTokens: 400, outputTokens: 100 }),
      );
      await tick();
      await call(ALICE, handleSendMessage({ text: "What do I hold?" }));
      await tick();
      expect(await statusOf(ALICE)).toMatchObject({ tokensToday: 2_000 });
    });

    it("reports in the currency the owner set, and in the time zone they set", async () => {
      await setUpAlice();
      await seedManualAccount(ALICE, "Cold", { symbol: "BTC", unitPrice: 50_000, amount: 2 });
      await db(ALICE).cache.put("fx:EUR", 1.25, 60 * 60_000);
      await call(ALICE, handleSetAssistantCurrency({ code: "EUR" }));
      await call(ALICE, handleSetTimeZone({ timeZone: "Europe/Berlin" }));
      expect(SetTimeZoneInput.safeParse({ timeZone: "Mars/Olympus_Mons" }).success).toBe(false);
      expect(await call(ALICE, handleGetAssistantSettings())).toEqual({
        defaultModel: DEFAULT,
        choreModel: null,
        timeZone: "Europe/Berlin",
        timeZoneSet: true,
        currency: "EUR",
      });
      let overview: unknown;
      scripted.script((input) =>
        Effect.map(callTool(input, "get_overview"), (out) => {
          overview = out;
          return { text: "", usage: { inputTokens: 0, outputTokens: 0 }, summary: "Looked." };
        }),
      );
      await tick();
      expect(overview).toMatchObject({
        currency: { code: "EUR", usd_per_unit: 1.25 },
        net_worth_usd: 100_000,
        net_worth_eur: 80_000,
        as_of: expect.stringContaining("(Europe/Berlin)"),
      });
      expect(await call(BOB, handleGetAssistantSettings())).toEqual({
        defaultModel: null,
        choreModel: null,
        timeZone: "UTC",
        timeZoneSet: false,
        currency: "USD",
      });
    });

    it("reads net worth history through its tool", async () => {
      await setUpAlice();
      await seedManualAccount(ALICE, "Cold", { symbol: "BTC", unitPrice: 50_000, amount: 1 });
      let history: unknown;
      scripted.script((input) =>
        Effect.map(callTool(input, "get_history", { range: "7d" }), (out) => {
          history = out;
          return { text: "", usage: { inputTokens: 0, outputTokens: 0 }, summary: "Looked back." };
        }),
      );
      await tick();
      expect(history).toMatchObject({ range: "7d", end_usd: 50_000 });
    });

    it("starts a sync of the owner's accounts and, asked not to wait, says only that it has not finished", async () => {
      await setUpAlice();
      const binance = await db(ALICE).accounts.create({
        connectorId: "binance",
        label: "Binance",
        creds: JSON.stringify({ apiKey: "k", secret: "s" }),
      });
      const portfolio = await db(ALICE).portfolios.ensureDefault();
      const outs: Array<unknown> = [];
      const refresh: Script = (input) =>
        Effect.map(callTool(input, "refresh_holdings", { wait_seconds: 0 }), (out) => {
          outs.push(out);
          return { text: "", usage: { inputTokens: 0, outputTokens: 0 }, summary: "Refreshed." };
        });
      scripted.script(refresh);
      await tick();
      expect(outs[0]).toMatchObject({
        finished: false,
        accounts: [{ account: "Binance", outcome: "still syncing" }],
        prices_refreshed: false,
        message: expect.stringContaining("had not finished"),
      });
      const round = Option.getOrThrow(await db(ALICE).syncRounds.get(portfolio.id));
      expect(round.accounts[binance.id]).toMatchObject({ status: "pending" });
      expect(round.finishedAt).toBeNull();

      // Asked again while that round runs: it joins it rather than opening a second.
      await call(ALICE, handleSendMessage({ text: "Refresh again" }));
      scripted.script(refresh);
      await tick();
      expect(Option.getOrThrow(await db(ALICE).syncRounds.get(portfolio.id)).roundId).toBe(
        round.roundId,
      );
    });

    // Prices never refresh here (no price job runs), so the tool waits out its whole bound.
    const REFRESH_WAIT_S = 3;
    it(
      "waits within the run for the sync to end and reports each account's real outcome",
      async () => {
        await setUpAlice();
        await db(ALICE).accounts.create({
          connectorId: "binance",
          label: "Binance",
          creds: JSON.stringify({ apiKey: "k", secret: "s" }),
        });
        await clearJobs();
        const outs: Array<unknown> = [];
        scripted.script((input) =>
          Effect.map(
            callTool(input, "refresh_holdings", { wait_seconds: REFRESH_WAIT_S }),
            (out) => {
              outs.push(out);
              return {
                text: "",
                usage: { inputTokens: 0, outputTokens: 0 },
                summary: "Refreshed.",
              };
            },
          ),
        );
        const running = tick();
        // The worker's part, played here: the round's job runs while the tool waits. Binance is out
        // of reach, so the account fails.
        let jobs = await takeRoundJobs();
        while (jobs.length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          jobs = await takeRoundJobs();
        }
        for (const job of jobs) await consumeJob(job);
        await running;
        expect(outs[0]).toMatchObject({
          finished: true,
          accounts: [{ account: "Binance", outcome: "failed" }],
          prices_refreshed: false,
          message: expect.stringContaining("Binance: failed"),
        });
      },
      4 * REFRESH_WAIT_S * 1_000,
    );
  });

  describe("memory", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const toolsThen =
      (steps: ReadonlyArray<[string, Record<string, unknown>]>, text: string): Script =>
      (input) =>
        Effect.as(
          Effect.forEach(steps, ([name, args]) => callTool(input, name, args)),
          { text, usage: { inputTokens: 0, outputTokens: 0 }, summary: text },
        );
    const pictureOf = (input: BrainInput | undefined, title: string) =>
      input?.picture.find((section) => section.title === title)?.body ?? "";
    const memoryScreen = (user = ALICE) => call(user, handleGetMemory({}));
    /** Every row the assistant keeps for a user. */
    const storedFor = async (user: string) => {
      const tables = [
        "assistant_events",
        "assistant_messages",
        "assistant_runs",
        "assistant_docs",
        "assistant_doc_versions",
        "assistant_memories",
      ];
      const rows = await Promise.all(
        tables.map((table) => sql(`SELECT * FROM ${table} WHERE user_id = ?`, user)),
      );
      return Object.fromEntries(tables.map((table, i) => [table, rows[i]]));
    };

    const introduced = async () => {
      await setUpAlice();
      scripted.script(say("Hi."));
      await tick();
    };

    it("keeps what the owner says, shows it on the memory screen, and the next run reads it", async () => {
      await introduced();
      scripted.script(
        toolsThen(
          [[REMEMBER, { text: "Alice reports in EUR.", importance: 4, source: "owner" }]],
          "Noted: you report in EUR.",
        ),
      );
      await call(ALICE, handleSendMessage({ text: "I think in euros, remember that" }));
      await tick();
      expect((await memoryScreen()).memories).toMatchObject([
        { text: "Alice reports in EUR.", source: "owner", importance: 4, expiresAt: null },
      ]);
      expect((await call(BOB, handleGetMemory({}))).memories).toEqual([]);

      scripted.script(say("Fine."));
      await call(ALICE, handleSendMessage({ text: "How am I doing?" }));
      await tick();
      expect(pictureOf(scripted.inputs.at(-1), MEMORY_SECTION_TITLE)).toContain(
        "Alice reports in EUR.",
      );
    });

    it("the owner's edits are what the very next run reads, and are theirs", async () => {
      await introduced();
      const { id } = await call(
        ALICE,
        handleAddMemory({ text: "Alice holds for years.", importance: 5, expiresAt: null }),
      );
      await call(
        ALICE,
        handleUpdateMemory({
          id,
          text: "Alice holds BTC for years.",
          importance: 5,
          expiresAt: null,
        }),
      );
      await call(ALICE, handleSetGoals({ text: "Tell me when BTC moves 10%." }));
      await call(ALICE, handleSetProfile({ text: "A patient long-term holder." }));

      scripted.script(say("Fine."));
      await call(ALICE, handleSendMessage({ text: "Anything new?" }));
      await tick();
      const input = scripted.inputs.at(-1);
      expect(pictureOf(input, MEMORY_SECTION_TITLE)).toContain(
        `[${id}] Alice holds BTC for years. (importance 5; your owner wrote it)`,
      );
      expect(pictureOf(input, GOALS_SECTION_TITLE)).toBe("Tell me when BTC moves 10%.");
      expect(pictureOf(input, PROFILE_SECTION_TITLE)).toBe("A patient long-term holder.");
      expect(await memoryScreen()).toMatchObject({
        memories: [{ id, text: "Alice holds BTC for years.", source: "manual" }],
        total: 1,
        goals: "Tell me when BTC moves 10%.",
        profile: "A patient long-term holder.",
      });
      expect(
        await sql("SELECT provenance FROM assistant_memories WHERE user_id = ?", ALICE),
      ).toEqual([{ provenance: "owner" }]);
    });

    it("searches and filters, forgets one, and clears all", async () => {
      await introduced();
      const later = Date.now() + 2 * DAY;
      await call(
        ALICE,
        handleAddMemory({ text: "Never trades perpetuals.", importance: 4, expiresAt: null }),
      );
      await call(
        ALICE,
        handleAddMemory({ text: "Travelling in Japan.", importance: 2, expiresAt: later }),
      );
      await call(
        ALICE,
        handleAddMemory({ text: "Lives in Lisbon.", importance: 3, expiresAt: null }),
      );
      const texts = async (query: Parameters<typeof handleGetMemory>[0]) =>
        (await call(ALICE, handleGetMemory(query))).memories.map((memory) => memory.text);
      expect(await texts({})).toEqual([
        "Never trades perpetuals.",
        "Lives in Lisbon.",
        "Travelling in Japan.",
      ]);
      expect(await texts({ query: "perpetual" })).toEqual(["Never trades perpetuals."]);
      expect(await texts({ durability: "temporary" })).toEqual(["Travelling in Japan."]);
      expect(await texts({ source: "owner" })).toEqual([]);

      const lisbon = (await memoryScreen()).memories.find((m) => m.text === "Lives in Lisbon.");
      await call(ALICE, handleDeleteMemory({ id: lisbon?.id ?? "" }));
      expect((await memoryScreen()).total).toBe(2);
      await call(ALICE, handleClearMemories());
      expect(await memoryScreen()).toMatchObject({ memories: [], total: 0 });
    });

    it("tells the next run what the owner deleted on the screen, which nothing else could show it", async () => {
      await introduced();
      const { id } = await call(
        ALICE,
        handleAddMemory({ text: "Wants a summary every Sunday.", importance: 4, expiresAt: null }),
      );
      await call(ALICE, handleSetGoals({ text: "Retire by 2040." }));
      scripted.script(say("Fine."));
      await call(ALICE, handleSendMessage({ text: "Hello" }));
      await tick();

      await call(ALICE, handleDeleteMemory({ id }));
      await call(ALICE, handleSetGoals({ text: "" }));
      scripted.script(say("Fine."));
      await call(ALICE, handleSendMessage({ text: "Anything new?" }));
      await tick();
      const changed = pictureOf(scripted.inputs.at(-1), OWNER_EDITS_SECTION_TITLE);
      expect(changed).toContain(`[${id}]: Wants a summary every Sunday.`);
      expect(changed).toContain("Retire by 2040.");
      expect(await memoryScreen()).toMatchObject({ memories: [], goals: "" });
      expect(
        await sql(
          "SELECT count(*)::int AS versions FROM assistant_doc_versions WHERE user_id = ? AND namespace = ?",
          ALICE,
          OWNER_EDITS_NAMESPACE,
        ),
      ).toEqual([{ versions: 0 }]);
    });

    it("refuses to keep a secret or an end that has passed, from the screen as from the bot", async () => {
      await introduced();
      const secret = await callExit(
        ALICE,
        handleAddMemory({ text: "my password is hunter2025", importance: 3, expiresAt: null }),
      );
      expect(failureOf(secret)).toMatchObject({ _tag: "db/InvalidInput", code: "secret" });
      const past = await callExit(
        ALICE,
        handleAddMemory({ text: "Away this week.", importance: 3, expiresAt: Date.now() - DAY }),
      );
      expect(failureOf(past)).toMatchObject({ _tag: "db/InvalidInput", code: "pastDate" });
      const profile = await callExit(
        ALICE,
        handleSetProfile({
          text: "Seed phrase: abandon ability able about above absent absorb abstract absurd abuse access accident",
        }),
      );
      expect(failureOf(profile)).toMatchObject({ code: "secret" });
      const goals = await callExit(
        ALICE,
        handleSetGoals({ text: "Rebalance monthly. key=Q7hxk29fLmZ" }),
      );
      expect(failureOf(goals)).toMatchObject({ code: "secret" });

      let refused: unknown;
      scripted.script((input) =>
        Effect.map(
          callTool(input, REMEMBER, { text: "API key: sk-ant-api03-abcdefghijklmnop" }),
          (out) => {
            refused = out;
            return {
              text: "I won't keep that.",
              usage: { inputTokens: 0, outputTokens: 0 },
              summary: "",
            };
          },
        ),
      );
      await call(
        ALICE,
        handleSendMessage({ text: "remember my key sk-ant-api03-abcdefghijklmnop" }),
      );
      await tick();
      expect(refused).toMatchObject({ failed: expect.stringContaining("secret") });
      expect(await memoryScreen()).toMatchObject({ memories: [], profile: "" });
    });

    it("in private mode it reads and keeps nothing, and the thread marks the exchange", async () => {
      await introduced();
      await call(
        ALICE,
        handleAddMemory({ text: "Alice reports in EUR.", importance: 5, expiresAt: null }),
      );
      scripted.script(
        toolsThen(
          [[REMEMBER, { text: "Alice is planning a house purchase." }]],
          "That stays between us.",
        ),
      );
      await call(ALICE, handleSendMessage({ text: "I'm buying a house", private: true }));
      await tick();
      const privateRun = scripted.inputs.at(-1);
      expect(privateRun?.tools.map((tool) => tool.name)).not.toContain(REMEMBER);
      expect(pictureOf(privateRun, MEMORY_SECTION_TITLE)).toBe("");
      expect(JSON.stringify(privateRun?.picture)).not.toContain("Alice reports in EUR.");
      expect((await memoryScreen()).memories.map((m) => m.text)).toEqual(["Alice reports in EUR."]);

      const thread = await call(ALICE, handleGetConversation({ limit: 50 }));
      expect(thread.items.slice(-2).map((item) => [item.kind, textOf(item), item.private])).toEqual(
        [
          ["letter", "I'm buying a house", true],
          ["message", "That stays between us.", true],
        ],
      );

      scripted.script(say("Fine."));
      await call(ALICE, handleSendMessage({ text: "And now?" }));
      await tick();
      expect(JSON.stringify(scripted.inputs.at(-1)?.picture)).not.toContain("buying a house");
      // Once the owner writes normally again, nothing of the private exchange is left anywhere.
      expect(JSON.stringify(await storedFor(ALICE))).not.toMatch(/house|between us/);
      const after = await call(ALICE, handleGetConversation({ limit: 50 }));
      expect(after.items.map((item) => textOf(item))).not.toContain("I'm buying a house");
    });

    it("a private run can set nothing up for later: no wake-up, no message, no goals, no pin or name", async () => {
      await introduced();
      scripted.script((input) =>
        Effect.succeed({
          text: "Noted.",
          usage: { inputTokens: 0, outputTokens: 0 },
          summary: `Owner plans to buy a house. Tools: ${input.tools.map((t) => t.name).join(",")}`,
        }),
      );
      await call(ALICE, handleSendMessage({ text: "Plan: sell BTC in March", private: true }));
      await tick();
      const tools = scripted.inputs.at(-1)?.tools.map((tool) => tool.name) ?? [];
      expect(tools).not.toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^(remember|forget|wake_me|cancel_wake|notify|propose_goals|pin|unpin|set_name)$/,
          ),
        ]),
      );
      const runs = await sql<{ summary: string }>(
        "SELECT summary FROM assistant_runs WHERE user_id = ? AND private = true",
        ALICE,
      );
      expect(runs.map((run) => run.summary)).toEqual([PRIVATE_RUN_SUMMARY]);
    });

    describe("skills", () => {
      const REVIEW = {
        name: "Weekly review",
        description: "When the Monday review is due.",
        body: "1. get_holdings.\n2. Three bullets, BTC share first.",
      };
      const skillScreen = () => call(ALICE, handleGetSkills());

      it("the owner writes, edits, restores, disables and deletes a skill, and the next run reads each change", async () => {
        await introduced();
        const { id } = await call(ALICE, handleSaveSkill(REVIEW));
        await call(
          ALICE,
          handleSaveSkill({ ...REVIEW, id, body: `${REVIEW.body}\n3. End with one question.` }),
        );
        expect(await skillScreen()).toMatchObject([
          { id, name: "Weekly review", writtenBy: "owner", enabled: true, version: 2 },
        ]);
        scripted.script(say("Fine."));
        await call(ALICE, handleSendMessage({ text: "Anything new?" }));
        await tick();
        expect(pictureOf(scripted.inputs.at(-1), SKILLS_SECTION_TITLE)).toContain(
          `[${id}] Weekly review (your owner wrote it): When the Monday review is due.`,
        );

        await call(ALICE, handleSetSkillEnabled({ id, enabled: false }));
        await call(ALICE, handleRestoreSkill({ id, version: 1 }));
        const versions = await call(ALICE, handleGetSkillVersions({ id }));
        expect(versions.map((version) => version.version)).toEqual([4, 3, 2, 1]);
        expect(await skillScreen()).toMatchObject([
          { id, body: REVIEW.body, enabled: false, version: 4 },
        ]);
        scripted.script(say("Fine."));
        await call(ALICE, handleSendMessage({ text: "Anything new?" }));
        await tick();
        const input = scripted.inputs.at(-1);
        expect(pictureOf(input, OWNER_EDITS_SECTION_TITLE)).toContain(
          `- edited skill [${id}] "Weekly review"; it is disabled`,
        );
        expect(pictureOf(input, SKILLS_SECTION_TITLE)).toContain(`Weekly review [${id}]`);

        await call(ALICE, handleDeleteSkill({ id }));
        expect(await skillScreen()).toEqual([]);
        scripted.script(say("Fine."));
        await call(ALICE, handleSendMessage({ text: "Anything new?" }));
        await tick();
        expect(pictureOf(scripted.inputs.at(-1), OWNER_EDITS_SECTION_TITLE)).toContain(
          `- deleted skill [${id}] "Weekly review"`,
        );
        expect(await call(BOB, handleGetSkills())).toEqual([]);
      });

      it("refuses a secret or a name already taken, from the screen", async () => {
        await introduced();
        await call(ALICE, handleSaveSkill(REVIEW));
        const secret = await callExit(
          ALICE,
          handleSaveSkill({ ...REVIEW, name: "Login", body: "password: hunter2025" }),
        );
        expect(failureOf(secret)).toMatchObject({ _tag: "db/InvalidInput", code: "secret" });
        const twin = await callExit(ALICE, handleSaveSkill({ ...REVIEW, name: "weekly review" }));
        expect(failureOf(twin)).toMatchObject({ code: "duplicateName" });
        expect(await skillScreen()).toHaveLength(1);
      });

      it("shows a skill the assistant wrote as its own, and when it last followed it", async () => {
        await introduced();
        let written: { id?: string } = {};
        scripted.script((input) =>
          Effect.map(
            callTool(input, WRITE_SKILL, { ...REVIEW, tools: ["get_holdings"] }),
            (out) => {
              written = out as { id?: string };
              return { text: "Written.", usage: { inputTokens: 0, outputTokens: 0 }, summary: "" };
            },
          ),
        );
        await call(ALICE, handleSendMessage({ text: "Every Monday, review my week" }));
        await tick();
        expect(await skillScreen()).toMatchObject([
          { id: written.id, writtenBy: "bot", lastUsedAt: null },
        ]);
        scripted.script(toolsThen([[READ_SKILL, { id: written.id }]], "Here it is."));
        await call(ALICE, handleSendMessage({ text: "Do the review now" }));
        await tick();
        const [shown] = await skillScreen();
        expect(shown?.lastUsedAt).toEqual(expect.any(Number));
      });
    });

    describe("reading the web", () => {
      const PAGE =
        "<html><body><nav>Menu Login</nav><h1>ETF approved</h1><p>Flows are large. <a href='https://news.example/story'>Read more</a></p><table><tr><td>2026-12-01</td><td>2500</td></tr><tr><td>2026-12-02</td><td>1900</td></tr></table><script>track()</script></body></html>";
      /** Serves the given pages and passes everything else to the providers' stub. */
      const servePages = (pages: Record<string, () => Response>) => {
        const providers = vi.mocked(globalThis.fetch).getMockImplementation();
        const inits: Array<RequestInit | undefined> = [];
        vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
          const url = String(input instanceof Request ? input.url : input);
          const page = pages[url];
          if (page === undefined) return (providers ?? fetch)(input, init);
          inits.push(init);
          return page();
        });
        return inits;
      };

      it("fetches a public page through the outbound guard and returns its readable text", async () => {
        await introduced();
        const inits = servePages({
          "https://news.example/": () =>
            new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }),
          "https://api.example/price": () => json({ btc: 91000 }),
        });
        const out: Array<unknown> = [];
        scripted.script((input) =>
          Effect.gen(function* () {
            out.push(yield* callTool(input, HTTP_GET, { url: "https://news.example/" }));
            out.push(yield* callTool(input, HTTP_GET, { url: "https://api.example/price" }));
            out.push(yield* callTool(input, HTTP_GET, { url: "file:///etc/passwd" }));
            return { text: "Read.", usage: { inputTokens: 0, outputTokens: 0 }, summary: "" };
          }),
        );
        await call(ALICE, handleSendMessage({ text: "What is on news.example?" }));
        await tick();
        const [page, api, file] = out as Array<Record<string, unknown>>;
        expect(page).toMatchObject({ status: 200, content_type: "text/html", truncated: false });
        expect(page?.text).toContain("ETF APPROVED");
        expect(page?.text).toContain("Read more [https://news.example/story]");
        expect(page?.text).toMatch(/2026-12-01 +2500\n2026-12-02 +1900/);
        expect(page?.text).not.toContain("Menu");
        expect(page?.text).not.toContain("track()");
        expect(api).toMatchObject({ text: '{"btc":91000}' });
        expect(file).toEqual({ failed: expect.stringContaining("only http and https") });
        expect(
          scripted.inputs.at(-1)?.tools.find((tool) => tool.name === HTTP_GET)?.description,
        ).toContain(
          "Fetching is for reading: a URL that sends a message, places an order or changes something elsewhere is not reading, and you do not fetch it.",
        );
        // The guard is the request's dispatcher: it checks every connection, redirects included.
        expect(inits.map((init) => (init as { dispatcher?: unknown })?.dispatcher)).toEqual([
          expect.anything(),
          expect.anything(),
        ]);
      });

      it("cuts a long page and says so, and stops a run that fetches too often", async () => {
        await introduced();
        servePages({
          "https://long.example/": () =>
            new Response("word ".repeat(10_000), { headers: { "content-type": "text/plain" } }),
        });
        const out: Array<unknown> = [];
        scripted.script((input) =>
          Effect.gen(function* () {
            for (let i = 0; i < 9; i++)
              out.push(yield* callTool(input, HTTP_GET, { url: "https://long.example/" }));
            return { text: "Read.", usage: { inputTokens: 0, outputTokens: 0 }, summary: "" };
          }),
        );
        await call(ALICE, handleSendMessage({ text: "Read it" }));
        await tick();
        const first = out[0] as { text: string; truncated: boolean };
        expect(first.truncated).toBe(true);
        expect(first.text).toHaveLength(20_000);
        expect(out.at(7)).toMatchObject({ status: 200 });
        expect(out.at(8)).toEqual({ failed: expect.stringContaining("8 fetches") });
      });
    });

    describe("searching the web", () => {
      const BRAVE_KEY = "BSA-bench-brave-key-1234";
      const braveAnswer = (query: string) =>
        json({
          web: {
            results: [
              {
                title: `About ${query}`,
                url: "https://news.example/etf",
                description: "Inflows were large.",
              },
            ],
          },
        });
      /** Answers Brave's search API and passes everything else to the providers' stub. */
      const serveBrave = () => {
        const providers = vi.mocked(globalThis.fetch).getMockImplementation();
        const asked: Array<{ query: string | null; token: string | null }> = [];
        vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
          const url = new URL(String(input instanceof Request ? input.url : input));
          if (url.host !== "api.search.brave.com") return (providers ?? fetch)(input, init);
          const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
          asked.push({
            query: url.searchParams.get("q"),
            token: headers.get("x-subscription-token"),
          });
          return braveAnswer(url.searchParams.get("q") ?? "");
        });
        return asked;
      };
      const searchToolOf = () =>
        scripted.inputs.at(-1)?.tools.find((tool) => tool.name === WEB_SEARCH);

      it("is the provider's own where it has one, and through the deployment's Brave key elsewhere", async () => {
        await introduced();
        scripted.script(say("Ok."));
        await call(ALICE, handleSendMessage({ text: "hi" }));
        await tick();
        expect(searchToolOf()?.native).toEqual({ kind: "web_search", maxUses: 5, only: true });

        vi.stubEnv("BRAVE_SEARCH_API_KEY", BRAVE_KEY);
        const asked = serveBrave();
        const out: Array<unknown> = [];
        scripted.script((input) =>
          Effect.gen(function* () {
            out.push(yield* callTool(input, WEB_SEARCH, { query: "bitcoin etf flows" }));
            return { text: "Found.", usage: { inputTokens: 0, outputTokens: 0 }, summary: "" };
          }),
        );
        await call(ALICE, handleSendMessage({ text: "Search for ETF flows" }));
        await tick();
        expect(searchToolOf()?.native?.only).toBe(false);
        expect(asked).toEqual([{ query: "bitcoin etf flows", token: BRAVE_KEY }]);
        expect(out[0]).toEqual({
          query: "bitcoin etf flows",
          results: [
            {
              title: "About bitcoin etf flows",
              url: "https://news.example/etf",
              snippet: "Inflows were large.",
            },
          ],
        });
        const thread = await call(ALICE, handleGetConversation({ limit: 50 }));
        const run = thread.items.filter((item) => item.kind === "run").at(-1);
        expect(JSON.stringify(run)).not.toContain(BRAVE_KEY);
      });

      it("counts the provider's searches with its own, shows each query and cited page, and stops at five", async () => {
        await introduced();
        vi.stubEnv("BRAVE_SEARCH_API_KEY", BRAVE_KEY);
        const asked = serveBrave();
        const out: Array<unknown> = [];
        scripted.script((input) =>
          Effect.gen(function* () {
            for (let i = 0; i < 3; i++)
              out.push(
                yield* callTool(input, WEB_SEARCH, {
                  native: true,
                  query: `q${i}`,
                  results: ["https://news.example/etf"],
                  cited: i === 2 ? ["https://news.example/etf"] : [],
                }),
              );
            for (let i = 0; i < 3; i++)
              out.push(yield* callTool(input, WEB_SEARCH, { query: `brave ${i}` }));
            return { text: "Found.", usage: { inputTokens: 0, outputTokens: 0 }, summary: "" };
          }),
        );
        await call(ALICE, handleSendMessage({ text: "Search a lot" }));
        await tick();
        expect(asked).toHaveLength(2);
        expect(out.at(2)).toEqual({
          query: "q2",
          results: ["https://news.example/etf"],
          cited: ["https://news.example/etf"],
        });
        expect(out.at(5)).toEqual({ failed: expect.stringContaining("5 searches") });
        const thread = await call(ALICE, handleGetConversation({ limit: 50 }));
        const run = thread.items.filter((item) => item.kind === "run").at(-1);
        const calls = run?.kind === "run" ? run.calls : [];
        expect(calls.filter((c) => c.name === WEB_SEARCH).map((c) => c.ok)).toEqual([
          true,
          true,
          true,
          true,
          true,
          false,
        ]);
        expect(calls[2]?.args).toContain('"cited":["https://news.example/etf"]');
      });
    });

    describe("a secret the owner pastes", () => {
      it("is cut out before the letter is stored, the model is told, and the letter is marked", async () => {
        await introduced();
        const key = "sk-ant-api03-Zq8xY2vB7nK4mP1rT6wE9sA3dF5gH0jL";
        scripted.script(say("Rotate that key."));
        await call(ALICE, handleSendMessage({ text: `Is this safe to share? ${key}` }));
        await tick();
        expect(JSON.stringify(scripted.inputs.at(-1))).toContain(
          `Is this safe to share? ${SECRET_REMOVED}`,
        );
        scripted.script(say("Rotate both."));
        await call(
          ALICE,
          handleSendMessage({ text: "key=Q7hxk29fLmZ secret=9f8e7d6c5b4a39281706f5e4d3c2b1a0" }),
        );
        await tick();
        expect(JSON.stringify(scripted.inputs.at(-1))).toContain(
          `key=${SECRET_REMOVED} secret=${SECRET_REMOVED}`,
        );
        const stored = JSON.stringify(await storedFor(ALICE));
        for (const value of ["Zq8xY2vB7nK4mP1rT6wE9sA3dF5gH0jL", "Q7hxk29fLmZ", "9f8e7d6c5b4a3928"])
          expect(stored).not.toContain(value);
        const thread = await call(ALICE, handleGetConversation({ limit: 50 }));
        expect(thread.items.find((item) => item.kind === "letter")).toMatchObject({
          text: `Is this safe to share? ${SECRET_REMOVED}`,
          secretsRemoved: 1,
        });
      });

      it("leaves addresses and ordinary words alone", async () => {
        await introduced();
        const text = "My wallet 0x52908400098527886E0F7030069857D2E4169EE7 holds ETH";
        scripted.script(say("Got it."));
        await call(ALICE, handleSendMessage({ text }));
        await tick();
        const thread = await call(ALICE, handleGetConversation({ limit: 50 }));
        expect(thread.items.find((item) => item.kind === "letter")).toMatchObject({
          text,
          secretsRemoved: 0,
        });
      });
    });

    describe("tasks", () => {
      const tasks = async () => (await call(ALICE, handleGetTasks())).tasks;
      const own = async () => (await tasks()).filter((task) => !task.routine);
      /** Alice asks for a Sunday summary; the assistant keeps the request and sets task t1 for it. */
      const weekly = async () => {
        await introduced();
        const { id } = await call(
          ALICE,
          handleAddMemory({
            text: "Wants a summary every Sunday.",
            importance: 4,
            expiresAt: null,
          }),
        );
        scripted.script(
          toolsThen(
            [
              [
                "wake_me",
                {
                  note: "send the weekly summary",
                  repeat: { at: "09:00", days: ["sun"] },
                  memory: id,
                },
              ],
            ],
            "Every Sunday at 09:00.",
          ),
        );
        await call(ALICE, handleSendMessage({ text: "A weekly summary on Sundays, please." }));
        await tick();
        return id;
      };

      it("lists each pending task by its short id, with its next time, repetition and memory, and the look around last", async () => {
        const memory = await weekly();
        const [task, ...rest] = await tasks();
        expect(task).toMatchObject({
          id: "t1",
          note: "send the weekly summary",
          repeats: { at: 9 * 60, days: ["sun"] },
          memory,
          memoryText: "Wants a summary every Sunday.",
          channel: null,
          paused: false,
          routine: false,
          history: [],
        });
        expect(task?.nextAt).toBeGreaterThan(Date.now());
        expect(rest).toMatchObject([{ id: "look-around", routine: true }]);
        expect(await call(BOB, handleGetTasks())).toMatchObject({ tasks: [] });
      });

      it("removing a task ends it at once, and the next run is told the owner removed it", async () => {
        await weekly();
        await call(ALICE, handleRemoveTask({ id: "t1" }));
        expect(await own()).toEqual([]);
        expect(
          await sql(
            "SELECT reason FROM assistant_events WHERE user_id = ? AND status = 'cancelled' AND text = 'send the weekly summary'",
            ALICE,
          ),
        ).toEqual([{ reason: "removed by the owner" }]);
        scripted.script(say("Fine."));
        await call(ALICE, handleSendMessage({ text: "Anything new?" }));
        await tick();
        expect(pictureOf(scripted.inputs.at(-1), OWNER_EDITS_SECTION_TITLE)).toContain(
          "- removed task [t1]: send the weekly summary",
        );
        expect(
          failureOf(await callExit(ALICE, handleRemoveTask({ id: "look-around" }))),
        ).toMatchObject({ code: "routine" });
      });

      it("a paused task keeps no time until resumed, then gets back the one it had; the next run hears of both", async () => {
        await weekly();
        const [before] = await own();
        await call(ALICE, handlePauseTask({ id: "t1" }));
        expect(await own()).toMatchObject([{ id: "t1", paused: true, nextAt: null }]);
        await call(ALICE, handleResumeTask({ id: "t1" }));
        expect(await own()).toMatchObject([{ id: "t1", paused: false, nextAt: before?.nextAt }]);
        scripted.script(say("Fine."));
        await call(ALICE, handleSendMessage({ text: "Anything new?" }));
        await tick();
        const told = pictureOf(scripted.inputs.at(-1), OWNER_EDITS_SECTION_TITLE);
        expect(told).toContain("- paused task [t1]");
        expect(told).toContain("- resumed task [t1]");
      });

      it("run now runs it once at once, keeps its next time, and its history says what was sent or why nothing was", async () => {
        await weekly();
        const [before] = await own();
        scripted.script(say("Your week: up 2%."));
        await call(ALICE, handleRunTask({ id: "t1" }));
        await tick();
        expect(scripted.inputs.at(-1)?.trigger.instruction).toContain(
          "Wants a summary every Sunday.",
        );
        scripted.script((input) =>
          Effect.succeed({
            text: "",
            usage: { inputTokens: 0, outputTokens: 0 },
            summary: `Nothing moved since the last summary; stayed quiet. ${input.trigger.kind}`,
          }),
        );
        await call(ALICE, handleRunTask({ id: "t1" }));
        await tick();
        const [task] = await own();
        expect(task?.nextAt).toBe(before?.nextAt);
        expect(task?.history).toMatchObject([
          {
            byOwner: true,
            outcome: "silent",
            sent: [],
            why: expect.stringContaining("stayed quiet"),
          },
          { byOwner: true, outcome: "sent", sent: ["Your week: up 2%."], why: null },
        ]);
      });

      it("deleting the memory a task serves ends the task at once, and the next run is told why", async () => {
        const memory = await weekly();
        await call(ALICE, handleDeleteMemory({ id: memory }));
        expect(await own()).toEqual([]);
        scripted.script(say("Fine."));
        await call(ALICE, handleSendMessage({ text: "Anything new?" }));
        await tick();
        const told = pictureOf(scripted.inputs.at(-1), OWNER_EDITS_SECTION_TITLE);
        expect(told).toContain(`- deleted memory [${memory}]`);
        expect(told).toContain(
          "- ended, with the memory it served, task [t1]: send the weekly summary",
        );
      });
    });
  });

  describe("numbers over time", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const HOUR = 60 * 60 * 1000;
    const outs: Array<unknown> = [];
    const steps =
      (calls: ReadonlyArray<[string, Record<string, unknown>]>): Script =>
      (input) =>
        Effect.as(
          Effect.forEach(calls, ([name, args]) =>
            Effect.map(callTool(input, name, args), (out) => outs.push(out)),
          ),
          { text: "", usage: { inputTokens: 0, outputTokens: 0 }, summary: "Worked." },
        );
    beforeEach(() => {
      outs.length = 0;
    });

    it("keeps a series in the store, computes over it, shows it on the Data screen, and the owner's delete reaches the next run", async () => {
      await setUpAlice();
      scripted.script(
        steps([
          [
            DEFINE_SERIES,
            {
              name: "fear-greed",
              unit: "points",
              description: "The fear and greed index.",
              source: "http_get of the index page",
            },
          ],
          [
            RECORD_POINTS,
            {
              series: "fear-greed",
              source: "index page",
              points: [
                { value: 40, at: "2026-01-01" },
                { value: 44, at: "2026-01-02" },
                { value: 47 },
              ],
            },
          ],
          [
            COMPUTE,
            { code: "return round(mean(series['fear-greed']), 2);", series: ["fear-greed"] },
          ],
        ]),
      );
      await tick();
      expect(outs[2]).toEqual({ result: 43.67 });
      expect(await call(ALICE, handleGetSeries())).toMatchObject([
        {
          name: "fear-greed",
          unit: "points",
          points: 3,
          last: { value: 47 },
          recent: [{ value: 40 }, { value: 44 }, { value: 47 }],
        },
      ]);
      expect(await call(BOB, handleGetSeries())).toEqual([]);
      expect(
        (await call(ALICE, handleGetSeriesPoints({ name: "fear-greed" }))).map((p) => p.value),
      ).toEqual([47, 44, 40]);

      await call(ALICE, handleDeleteSeries({ name: "fear-greed" }));
      expect(await call(ALICE, handleGetSeries())).toEqual([]);
      expect(
        failureOf(await callExit(ALICE, handleDeleteSeries({ name: "fear-greed" }))),
      ).toMatchObject({ _tag: "db/InvalidInput" });
      scripted.script(say("Fine."));
      await call(ALICE, handleSendMessage({ text: "Anything new?" }));
      await tick();
      expect(
        scripted.inputs.at(-1)?.picture.find((s) => s.title === OWNER_EDITS_SECTION_TITLE)?.body,
      ).toContain("- deleted series [fear-greed] (The fear and greed index.) and all its points");
      expect(
        await sql(
          "SELECT count(*)::int AS n FROM assistant_series_points WHERE user_id = ?",
          ALICE,
        ),
      ).toEqual([{ n: 0 }]);
    });

    it("compares the portfolio at two moments from the stored syncs, per holding", async () => {
      await setUpAlice();
      const binance = await seedAccount(ALICE, "Binance", "binance");
      const now = Date.now();
      await seedSnapshot(ALICE, binance.id, now - 8 * DAY, [
        { tokenId: "token-btc", amount: 1, usdValue: 50_000 },
        { tokenId: "token-eth", amount: 10, usdValue: 30_000 },
      ]);
      await seedSnapshot(ALICE, binance.id, now - 3 * HOUR, [
        { tokenId: "token-btc", amount: 1, usdValue: 60_000 },
        { tokenId: "token-eth", amount: 10, usdValue: 27_000 },
      ]);
      scripted.script(
        steps([
          ["get_period_change", { from: "7d", to: "2h" }],
          ["get_period_change", { from: "now" }],
        ]),
      );
      await tick();
      expect(outs[0]).toMatchObject({
        net_worth: { from_usd: 80_000, to_usd: 87_000, change_usd: 7_000, change_pct: 8.75 },
        holdings: [
          { token_id: "token-btc", value_change_usd: 10_000, price_change_pct: 20 },
          { token_id: "token-eth", value_change_usd: -3_000, price_change_pct: -10 },
        ],
      });
      expect(outs[1]).toEqual({ failed: "from must be before to" });
    });

    it("reads today's close and now from the same valuation, after the price moved since the sync", async () => {
      await setUpAlice();
      const btc = await dbFor(ALICE).transfer.importToken({ symbol: "BTC", name: "Bitcoin" }, [
        { namer: "coingecko", localName: "issued:bitcoin" },
      ]);
      const binance = await seedAccount(ALICE, "Binance", "binance");
      const now = Date.now();
      await seedSnapshot(ALICE, binance.id, now - 3 * DAY, [
        { tokenId: btc, amount: 1, usdValue: 90_000, selfPrice: 90_000 },
      ]);
      await seedSnapshot(ALICE, binance.id, now - HOUR, [
        { tokenId: btc, amount: 1, usdValue: 95_000, selfPrice: 95_000 },
      ]);
      // The market moved after the last sync: now and today's close must both say so.
      await sql("UPDATE tokens SET unit_price = 80000, price_as_of = ? WHERE id = ?", now, btc);
      await call(ALICE, handleUpdateValuationSettings({ mode: "source-first" }));
      scripted.script(steps([["get_period_change", { from: "2d", daily: true, tokens: ["BTC"] }]]));
      await tick();
      const out = outs[0] as {
        net_worth: { to_usd: number };
        holdings: Array<{ to: { value_usd: number } }>;
        daily: Array<{ net_worth_usd: number; tokens: Record<string, { value_usd: number }> }>;
      };
      expect(out.net_worth.to_usd).toBe(80_000);
      expect(out.holdings[0]?.to.value_usd).toBe(80_000);
      expect(out.daily.at(-1)).toMatchObject({
        net_worth_usd: 80_000,
        tokens: { BTC: { value_usd: 80_000, price_usd: 80_000 } },
      });
    });
  });
});
