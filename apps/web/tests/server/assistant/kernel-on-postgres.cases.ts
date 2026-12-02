import { BrainError, type Capability, FIRST_RUN, WAKE } from "@folio/bot";
import { callTool, SILENT, say } from "@folio/bot/testing";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { sql } from "../_kit/database";
import { freshUser } from "../_kit/user";
import { enableAssistant, HOUR, MINUTE, makeRig, OWNER, run } from "./_rig";

describe("assistant/kernel-on-postgres", () => {
  // A representative set of the kernel's own scenarios (`packages/bot/tests`), run against the
  // Postgres store: what they assert is what the in-memory reference store does.

  const OTHER = `${OWNER}-other`;

  // The host ticks every owner in the database with a key and a default, so start from none.
  beforeEach(async () => {
    await sql("DELETE FROM model_keys");
    await sql("DELETE FROM assistant_settings");
    await freshUser(OWNER);
    await freshUser(OTHER);
  });

  /** A capability written outside the package, the way a host would write one. */
  const probe: Capability = {
    name: "probe",
    recall: (ctx) =>
      Effect.map(ctx.docs("probe"), (docs) => [
        { title: "Probe", body: docs.map((doc) => `${doc.key}=${doc.body}`).join(";") },
      ]),
    tools: (tools, ctx) => [
      ...tools,
      {
        name: "remember",
        description: "writes a value",
        parameters: {},
        execute: (args) => ctx.draft.putDoc("probe", "value", String(args)),
      },
      {
        name: "say_to_owner",
        description: "sends a message",
        parameters: {},
        execute: (args) => Effect.sync(() => ctx.draft.send({ text: String(args) }).id),
      },
    ],
  };

  const fail = (failure: "retryable" | "fatal" | "budget") => () =>
    Effect.fail(new BrainError({ failure, detail: "boom" }));

  const recent = (rig: ReturnType<typeof makeRig>) =>
    rig.brain.inputs.at(-1)?.picture.find((section) => section.title === "What happened recently")
      ?.body ?? "";

  describe("first run and wake-ups", () => {
    it("starts life with a first run nobody asked for, once", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          yield* Effect.flatMap(rig.boot(), (bot) => bot.drain);
          yield* Effect.flatMap(rig.boot(), (bot) => bot.drain);
          expect(rig.brain.inputs.map((input) => input.trigger.kind)).toEqual([FIRST_RUN]);
        }),
      ));

    it("acts when a wake-up comes due, and wakes once for those missed while it was down", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          const bot = yield* rig.boot();
          yield* bot.drain;
          for (const id of ["w1", "w2", "w3"])
            yield* bot.receive({ id, kind: WAKE, provenance: "self", text: id, dueAt: HOUR });
          yield* TestClock.adjust(59 * MINUTE);
          yield* bot.drain;
          expect(rig.brain.inputs).toHaveLength(1);
          yield* TestClock.adjust(3 * HOUR + MINUTE);
          yield* Effect.flatMap(rig.boot(), (restarted) => restarted.drain);
          const trigger = rig.brain.inputs.at(-1)?.trigger;
          expect(trigger?.events.map((event) => event.id)).toEqual(["w1", "w2", "w3"]);
          expect(trigger?.lateByMs).toBe(3 * HOUR);
        }),
      ));

    it("keeps what it wrote across a restart", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig([probe]);
          const bot = yield* rig.boot();
          rig.brain.script((input) => Effect.as(callTool(input, "remember", "42"), SILENT));
          yield* bot.drain;
          const restarted = yield* rig.boot();
          yield* restarted.receive({ id: "m1", provenance: "owner", text: "hi" });
          yield* restarted.drain;
          expect(rig.brain.inputs.at(-1)?.picture).toContainEqual({
            title: "Probe",
            body: "value=42",
          });
        }),
      ));
  });

  describe("dedup and the outbox", () => {
    it("runs once for an inbound event delivered twice", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          const bot = yield* rig.boot();
          yield* bot.drain;
          expect(yield* bot.receive({ id: "hook-1", provenance: "outside", text: "x" })).toBe(
            "accepted",
          );
          expect(yield* bot.receive({ id: "hook-1", provenance: "outside", text: "x" })).toBe(
            "duplicate",
          );
          yield* bot.drain;
          yield* bot.receive({ id: "hook-1", provenance: "outside", text: "x" });
          yield* bot.drain;
          expect(rig.brain.inputs).toHaveLength(2);
        }),
      ));

    it("retries a failed send without running the brain again", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          const bot = yield* rig.boot();
          yield* bot.drain;
          rig.brain.script(say("answer"));
          rig.transport.respond("retryable");
          yield* bot.receive({ id: "m1", provenance: "owner", text: "q" });
          yield* bot.drain;
          expect(rig.transport.delivered()).toHaveLength(0);
          yield* TestClock.adjust(MINUTE);
          yield* bot.drain;
          expect(rig.transport.delivered()).toHaveLength(1);
          expect(rig.brain.inputs).toHaveLength(2);
          expect(yield* rig.store.messages(OWNER, { status: "sent" })).toHaveLength(1);
        }),
      ));

    it("never replays a send whose outcome is unknown, even after a restart", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          const bot = yield* rig.boot();
          yield* bot.drain;
          rig.brain.script(say("answer"));
          rig.transport.respond("unknown");
          yield* bot.receive({ id: "m1", provenance: "owner", text: "q" });
          yield* bot.drain;
          yield* TestClock.adjust(HOUR);
          const restarted = yield* rig.boot();
          yield* restarted.recover;
          yield* restarted.drain;
          expect(rig.transport.attempts).toHaveLength(1);
          expect(yield* rig.store.messages(OWNER, { status: "unknown" })).toHaveLength(1);
        }),
      ));
  });

  describe("failure and retry", () => {
    it("retries with backoff, then buries a poison event with one notice", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          const bot = yield* rig.boot();
          yield* bot.drain;
          rig.brain.script(fail("retryable"), fail("retryable"), fail("retryable"));
          yield* bot.receive({ id: "m1", provenance: "owner", text: "q" });
          yield* bot.drain;
          yield* bot.drain;
          expect(rig.brain.inputs).toHaveLength(2);
          for (let round = 0; round < 6; round++) {
            yield* TestClock.adjust(HOUR);
            yield* bot.drain;
          }
          expect(rig.brain.inputs).toHaveLength(4);
          expect(yield* rig.store.events(OWNER, { status: "dead" })).toHaveLength(1);
          expect(rig.transport.delivered()).toHaveLength(1);
          expect(rig.transport.delivered()[0]?.text).toContain("dropped");
        }),
      ));

    it("leaves no trace of a failed run to repeat", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig([probe]);
          const bot = yield* rig.boot();
          yield* bot.drain;
          rig.brain.script(
            (input) =>
              Effect.andThen(
                callTool(input, "say_to_owner", "half-done"),
                Effect.fail(new BrainError({ failure: "retryable", detail: "boom" })),
              ),
            say("done"),
          );
          yield* bot.receive({ id: "m1", provenance: "owner", text: "q" });
          yield* bot.drain;
          yield* TestClock.adjust(HOUR);
          yield* bot.drain;
          expect(rig.transport.delivered().map((message) => message.text)).toEqual(["done"]);
        }),
      ));

    it("pauses when its model access is gone, says so once, and runs both letters on resume", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          const bot = yield* rig.boot();
          yield* bot.drain;
          rig.brain.script(fail("budget"));
          yield* bot.receive({ id: "m1", provenance: "owner", text: "one" });
          yield* bot.receive({ id: "m2", provenance: "owner", text: "two", thread: "other" });
          yield* bot.drain;
          yield* TestClock.adjust(HOUR);
          yield* bot.drain;
          expect(rig.brain.inputs).toHaveLength(2);
          expect(yield* bot.pending).toHaveLength(2);
          yield* bot.resume;
          yield* bot.drain;
          expect(rig.brain.inputs).toHaveLength(4);
          expect(rig.transport.delivered().filter((message) => !message.reply)).toHaveLength(1);
        }),
      ));

    it("counts a run cut by a restart as a failed attempt and tries again", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          const bot = yield* rig.boot();
          yield* bot.drain;
          rig.brain.script(() => Effect.never, say("recovered"));
          yield* bot.receive({ id: "m1", provenance: "owner", text: "q" });
          const cut = yield* Effect.forkChild(bot.drain);
          // Real I/O sits between the claim and the brain call: wait until the run is in the brain.
          while (rig.brain.inputs.length < 2)
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
          yield* Fiber.interrupt(cut);
          const restarted = yield* rig.boot();
          yield* restarted.recover;
          yield* restarted.drain;
          expect(rig.transport.delivered()).toHaveLength(0);
          yield* TestClock.adjust(HOUR);
          yield* restarted.drain;
          expect(rig.transport.delivered().map((message) => message.text)).toEqual(["recovered"]);
          expect((yield* rig.store.events(OWNER, { status: "done" })).at(-1)?.attempts).toBe(2);
        }),
      ));
  });

  describe("provenance", () => {
    it("marks what an outside-started run wrote and said as outside, and never replies to it", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig([probe]);
          const bot = yield* rig.boot();
          yield* bot.drain;
          rig.brain.script((input) =>
            Effect.gen(function* () {
              yield* callTool(input, "remember", "from a webhook");
              yield* callTool(input, "say_to_owner", "a webhook says ETH fell");
              return { ...SILENT, text: "ok" };
            }),
          );
          yield* bot.receive({ id: "hook", provenance: "outside", text: "x" });
          yield* bot.drain;
          expect(yield* rig.store.doc(OWNER, "probe", "value")).toMatchObject({
            provenance: "outside",
          });
          expect(rig.transport.delivered()).toMatchObject([
            { text: "a webhook says ETH fell", provenance: "outside", reply: false },
          ]);
        }),
      ));
  });

  describe("owners", () => {
    it("keeps each owner's events, memory and messages apart in one host", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig([probe]);
          const host = yield* rig.host;
          const alice = yield* host.bot(OWNER);
          yield* host.bot(OTHER);
          rig.brain.script(
            (input) => Effect.as(callTool(input, "remember", `for ${input.owner}`), SILENT),
            (input) => Effect.as(callTool(input, "remember", `for ${input.owner}`), SILENT),
          );
          yield* host.tick;
          rig.brain.script(say("hello alice"));
          yield* alice.receive({ id: "m1", provenance: "owner", text: "hi" });
          yield* host.tick;
          expect((yield* rig.store.doc(OWNER, "probe", "value"))?.body).toBe(`for ${OWNER}`);
          expect((yield* rig.store.doc(OTHER, "probe", "value"))?.body).toBe(`for ${OTHER}`);
          expect(rig.transport.delivered().map((message) => message.owner)).toEqual([OWNER]);
          expect(yield* rig.store.messages(OTHER)).toHaveLength(0);
        }),
      ));

    it("a store refuses a commit that spans two owners, writing neither", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          const event = (owner: string) => ({
            _tag: "EventInsert" as const,
            event: {
              id: "e1",
              owner,
              kind: "message",
              thread: "main",
              provenance: "owner" as const,
              dueAt: 0,
              createdAt: 0,
              status: "pending" as const,
              attempts: 0,
            },
          });
          const exit = yield* Effect.exit(rig.store.commit([event(OWNER), event(OTHER)]));
          expect(exit._tag).toBe("Failure");
          expect(yield* rig.store.events(OWNER)).toEqual([]);
          expect(yield* rig.store.events(OTHER)).toEqual([]);
        }),
      ));

    it("a fresh host ticks only owners with a key and a default model", () =>
      run(
        Effect.gen(function* () {
          yield* Effect.promise(() => enableAssistant(OWNER));
          const rig = makeRig();
          const host = yield* rig.host;
          yield* host.tick;
          expect(rig.brain.inputs.map((input) => input.owner)).toEqual([OWNER]);
          expect(yield* rig.store.events(OTHER)).toEqual([]);
        }),
      ));
  });

  describe("timeline", () => {
    it("shows its whole life: letters, summary, what it said", () =>
      run(
        Effect.gen(function* () {
          const rig = makeRig();
          const bot = yield* rig.boot();
          rig.brain.script(say("", "I introduced myself."), say("1234 USD", "I answered."));
          yield* bot.drain;
          yield* TestClock.adjust(HOUR);
          yield* bot.receive({ id: "m1", provenance: "owner", text: "net worth?" });
          yield* bot.drain;
          expect(yield* bot.timeline(10)).toMatchObject([
            {
              at: HOUR,
              kind: "message",
              provenance: "owner",
              status: "ok",
              letters: [{ id: "m1", text: "net worth?" }],
              summary: "I answered.",
              sent: [{ to: "conversation", text: "1234 USD", status: "sent" }],
            },
            { at: 0, kind: "first-run", letters: [{ id: "first-run" }], sent: [] },
          ]);
          expect(recent(rig)).toContain("first-run from self: -> I introduced myself.");
        }),
      ));
  });
});
