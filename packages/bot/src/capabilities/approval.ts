import { Effect, Option, Schema } from "effect";
import type { Inbound } from "../bot";
import type { Capability, Handling, RunContext } from "../capability";
import { type BotTool, type StoreError, ToolError } from "../ports";
import { type BotEvent, MESSAGE, type Section } from "../types";
import { makeLocalTime } from "./local-time";

export const APPROVALS_NAMESPACE = "approvals";
export const APPROVAL = "approval";
export const APPROVAL_EXPIRED = "approval-expired";
export const APPROVAL_RESULT = "approval-result";
export const APPROVAL_AUTO = "approval-auto";
export const WAITING_FOR_OWNER = "waiting for the owner";
export const WAITING_SECTION_TITLE = "Waiting on your owner";
export const PROCEEDS_UNLESS_REVOKED = "proceeds unless the owner says no";

const HOUR_MS = 3_600_000;
export const DEFAULT_APPROVAL_EXPIRY_MS = 24 * HOUR_MS;
export const DEFAULT_REVOKE_MS = HOUR_MS;
export const DEFAULT_APPROVAL_TIME_ZONE = "UTC";

export interface ApprovalConfig {
  /** How long the owner has to answer before a request is closed unanswered. */
  readonly expiryMs: number;
  /** How long the owner has to say no before something they asked for themself goes ahead. */
  readonly revokeMs: number;
  /** IANA zone the deadlines are written in, for the owner and the brain alike. */
  readonly timeZone: string;
}

export const DEFAULT_APPROVAL_CONFIG: ApprovalConfig = {
  expiryMs: DEFAULT_APPROVAL_EXPIRY_MS,
  revokeMs: DEFAULT_REVOKE_MS,
  timeZone: DEFAULT_APPROVAL_TIME_ZONE,
};

export type ApprovalDecision = "approve" | "deny";

const Outcome = Schema.Struct({ ok: Schema.Boolean, detail: Schema.String });

const Request = Schema.Struct({
  tool: Schema.String,
  args: Schema.optional(Schema.Unknown),
  /** `ask` (or absent) runs only on the owner's yes; `auto` runs at `autoAt` unless they say no. */
  mode: Schema.optional(Schema.Literals(["ask", "auto"])),
  /** `proceeded` is an `auto` request that ran because nobody revoked it. */
  status: Schema.Literals(["pending", "approved", "denied", "expired", "proceeded"]),
  requestedAt: Schema.Number,
  expiresAt: Schema.optional(Schema.Number),
  autoAt: Schema.optional(Schema.Number),
  /** The run that made the request was started by outside data. */
  outside: Schema.optional(Schema.Boolean),
  thread: Schema.String,
  outcome: Schema.optional(Outcome),
});
type Request = typeof Request.Type;
type Outcome = typeof Outcome.Type;

const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Request));
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    decision: Schema.Literals(["approve", "deny"]),
    note: Schema.optional(Schema.String),
  }),
);
const decodeId = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));

const toJson = Option.liftThrowable((value: unknown): string | undefined => JSON.stringify(value));
const render = (value: unknown): string => Option.getOrUndefined(toJson(value)) ?? String(value);

const TEXT_GOES_TO_OWNER = "Your final text is sent to your owner; leave it empty to say nothing.";
const OUTCOME_GOES_TO_OWNER =
  "Your owner already saw the request and what became of it. Your final text is sent to them: write only what they do not know yet (it failed, or what changes now), and leave it empty to say nothing.";

const ORIGINAL = Symbol("approval/original");
interface Guarded extends BotTool {
  readonly [ORIGINAL]: BotTool;
}
const isGuarded = (tool: BotTool): tool is Guarded => ORIGINAL in tool;

const describe = (request: Pick<Request, "tool" | "args">): string =>
  `"${request.tool}" with arguments ${render(request.args ?? {})}`;

/** The request as the owner reads it: the tool's own words when it has them. */
const forOwner = (tool: BotTool, args: unknown): string =>
  tool.requestText?.(args) ?? `run ${describe({ tool: tool.name, args })}`;

const readRequest = (ctx: RunContext, id: string): Effect.Effect<Request | undefined, StoreError> =>
  Effect.map(ctx.doc(APPROVALS_NAMESPACE, id), (doc) =>
    doc === undefined ? undefined : Option.getOrUndefined(decodeRequest(doc.body)),
  );

const writeRequest = (ctx: RunContext, id: string, request: Request) =>
  ctx.draft.putDoc(APPROVALS_NAMESPACE, id, JSON.stringify(request));

/**
 * The owner's answer to a request, with whatever they said along with it. A second answer to the
 * same request is a duplicate delivery.
 */
export const answerApproval = (id: string, decision: ApprovalDecision, note?: string): Inbound => ({
  id: `${APPROVAL}:${id}`,
  kind: APPROVAL,
  provenance: "owner",
  payload: { id, decision, ...(note === undefined ? {} : { note }) },
});

const ownerSaid = (note: string | undefined): string => {
  const words = note?.trim() ?? "";
  return words === "" ? "" : ` Your owner said: "${words}"`;
};

interface Verdict {
  /** Whether the brain has something to react to. */
  readonly acted: boolean;
  readonly line: string;
}

const ignored = (line: string): Verdict => ({ acted: false, line });
const acted = (line: string): Verdict => ({ acted: true, line });

const runOriginal = (request: Request, ctx: RunContext): Effect.Effect<Outcome, StoreError> => {
  const tool = ctx.allTools().find((candidate) => candidate.name === request.tool);
  if (tool === undefined || !isGuarded(tool))
    return Effect.succeed({ ok: false, detail: "the tool is no longer available" });
  return tool[ORIGINAL].execute(request.args).pipe(
    Effect.map((value) => ({ ok: true, detail: render(value) })),
    Effect.catchTag("bot/ToolError", (error) =>
      Effect.succeed({ ok: false, detail: error.reason }),
    ),
  );
};

const ran = (outcome: Outcome): string =>
  outcome.ok ? `It ran and returned: ${outcome.detail}` : `It ran and failed: ${outcome.detail}`;

const answer = (event: BotEvent, ctx: RunContext): Effect.Effect<Verdict, StoreError> =>
  Effect.gen(function* () {
    if (event.provenance !== "owner")
      return ignored("an answer that did not come from the owner was ignored");
    const payload = decodeAnswer(event.payload);
    if (Option.isNone(payload)) return ignored("a malformed answer was ignored");
    const { id, decision } = payload.value;
    const said = ownerSaid(payload.value.note);
    const request = yield* readRequest(ctx, id);
    if (request === undefined) return ignored(`there is no request ${id}`);
    if (request.status !== "pending") return ignored(`request ${id} was already ${request.status}`);
    // The owner's answer outranks the bot's own expiry event, so it can arrive first after the deadline.
    if (request.expiresAt !== undefined && ctx.now >= request.expiresAt) {
      yield* writeRequest(ctx, id, { ...request, status: "expired" });
      return ignored(`request ${id} had expired`);
    }
    const what = describe(request);
    if (decision === "deny") {
      yield* writeRequest(ctx, id, { ...request, status: "denied" });
      return acted(
        `Your owner declined request ${id}: ${what}. It was not run. Do not try it again unless they ask.${said}`,
      );
    }
    const outcome = yield* runOriginal(request, ctx);
    yield* writeRequest(ctx, id, { ...request, status: "approved", outcome });
    return acted(`Your owner approved request ${id}: ${what}. ${ran(outcome)}${said}`);
  });

/** The line the brain reads when an unrevoked request went ahead; nothing when it must not. */
const proceed = (event: BotEvent, ctx: RunContext): Effect.Effect<string | undefined, StoreError> =>
  Effect.gen(function* () {
    // Only the bot's own timer may let a request through; a forged one from outside must not.
    if (event.provenance !== "self") return undefined;
    const payload = decodeId(event.payload);
    if (Option.isNone(payload)) return undefined;
    const { id } = payload.value;
    const request = yield* readRequest(ctx, id);
    if (request?.status !== "pending" || request.mode !== "auto") return undefined;
    if (request.autoAt === undefined || ctx.now < request.autoAt) return undefined;
    const outcome = yield* runOriginal(request, ctx);
    yield* writeRequest(ctx, id, { ...request, status: "proceeded", outcome });
    return `Your owner was told about request ${id} and did not say no, so it went ahead: ${describe(request)}. ${ran(outcome)}`;
  });

/** The line the brain reads when a request ran out unanswered; nothing when it was answered. */
const expire = (event: BotEvent, ctx: RunContext): Effect.Effect<string | undefined, StoreError> =>
  Effect.gen(function* () {
    // Only the bot's own timer may close a request; a forged one from outside must not.
    if (event.provenance !== "self") return undefined;
    const payload = decodeId(event.payload);
    if (Option.isNone(payload)) return undefined;
    const { id } = payload.value;
    const request = yield* readRequest(ctx, id);
    if (request?.status !== "pending" || request.mode === "auto") return undefined;
    yield* writeRequest(ctx, id, { ...request, status: "expired" });
    return `Request ${id} expired without an answer from your owner: ${describe(request)}. It was not run. Your owner has not been told; decide whether it is worth telling them or asking again.`;
  });

/**
 * It asks before acting. A tool marked `needsApproval` becomes a request to the owner; the run
 * ends there, and the owner's answer (`answerApproval`) is a new event that runs the tool.
 * A tool marked `unless-revoked`, requested while answering the owner's own message, is announced
 * instead and runs after `revokeMs` unless the owner denies it first.
 *
 * List it after every capability whose tools it guards: it only sees the tools gathered before it.
 */
export const approval = (config: Partial<ApprovalConfig> = {}): Capability => {
  const { expiryMs, revokeMs, timeZone } = { ...DEFAULT_APPROVAL_CONFIG, ...config };
  const local = makeLocalTime(timeZone);

  const waitingFor = (request: Request): string => {
    const origin = request.outside === true ? "; the request arose from outside data" : "";
    if (request.mode === "auto" && request.autoAt !== undefined)
      return `will happen at ${local.format(request.autoAt)} unless your owner says no${origin}`;
    const deadline =
      request.expiresAt === undefined ? "" : ` before ${local.format(request.expiresAt)}`;
    return `needs your owner's yes${deadline}${origin}`;
  };

  const ask = (ctx: RunContext, id: string, tool: BotTool, args: unknown) =>
    Effect.gen(function* () {
      const outside = ctx.trigger.provenance === "outside";
      const expiresAt = ctx.now + expiryMs;
      const request: Request = {
        tool: tool.name,
        args,
        mode: "ask",
        status: "pending",
        requestedAt: ctx.now,
        expiresAt,
        ...(outside ? { outside } : {}),
        thread: ctx.trigger.thread,
      };
      yield* writeRequest(ctx, id, request);
      ctx.draft.send({
        text: [
          `I would like to ${forOwner(tool, args)}`,
          "",
          ...(outside
            ? ["This request arose from outside data, not from anything you asked me."]
            : []),
          `Request id: ${id}`,
          `Nothing happens unless you approve before ${local.format(expiresAt)}.`,
        ].join("\n"),
        system: true,
      });
      ctx.draft.insertEvent({
        id: `${id}:expiry`,
        kind: APPROVAL_EXPIRED,
        dueAt: expiresAt,
        thread: request.thread,
        provenance: "self",
        payload: { id },
      });
      return {
        status: WAITING_FOR_OWNER,
        id,
        message:
          "Your owner has been asked. Nothing has changed and nothing happens unless they approve: do not say it is done, and do not repeat the request to them. End your turn; their answer arrives as a new event.",
      };
    });

  const announce = (ctx: RunContext, id: string, tool: BotTool, args: unknown) =>
    Effect.gen(function* () {
      const autoAt = ctx.now + revokeMs;
      const request: Request = {
        tool: tool.name,
        args,
        mode: "auto",
        status: "pending",
        requestedAt: ctx.now,
        autoAt,
        thread: ctx.trigger.thread,
      };
      const when = local.format(autoAt);
      yield* writeRequest(ctx, id, request);
      ctx.draft.send({
        text: [
          `Following your message, I will ${forOwner(tool, args)}`,
          "",
          `This happens at ${when} unless you say no.`,
          `Request id: ${id}`,
        ].join("\n"),
        system: true,
      });
      ctx.draft.insertEvent({
        id: `${id}:auto`,
        kind: APPROVAL_AUTO,
        dueAt: autoAt,
        thread: request.thread,
        provenance: "self",
        payload: { id },
      });
      return {
        status: PROCEEDS_UNLESS_REVOKED,
        id,
        message: `Your owner has been told exactly what will happen and when. Until then nothing has changed: do not say it is done. You may say it takes effect at ${when} unless they object. The outcome arrives as a new event.`,
      };
    });

  /**
   * The brain hears an outcome in a run of its own: from `owner` when the owner answered, from
   * `self` when the request went ahead because nobody did.
   */
  const report = (ctx: RunContext, lines: ReadonlyArray<string>, from: "owner" | "self") =>
    ctx.draft.insertEvent({
      kind: APPROVAL_RESULT,
      dueAt: ctx.now,
      thread: ctx.trigger.thread,
      text: lines.join("\n"),
      provenance: from,
    });

  const guard = (tool: BotTool, ctx: RunContext, nextId: () => string): Guarded => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    outside: tool.outside,
    needsApproval: false,
    [ORIGINAL]: tool,
    execute: (args) => {
      if (Option.isNone(toJson(args)))
        return Effect.fail(new ToolError({ reason: "the arguments cannot be stored as JSON" }));
      // Silence is consent only for what the owner asked for in the message being answered.
      const ownerAsked =
        tool.needsApproval === "unless-revoked" &&
        ctx.trigger.kind === MESSAGE &&
        ctx.trigger.provenance === "owner";
      return (ownerAsked ? announce : ask)(ctx, nextId(), tool, args);
    },
  });

  return {
    name: "approval",
    tools: (tools, ctx) => {
      let requests = 0;
      const nextId = () => `${ctx.runId}:a${++requests}`;
      return tools.map((tool) => (tool.needsApproval ? guard(tool, ctx, nextId) : tool));
    },
    recall: (ctx) =>
      Effect.map(ctx.docs(APPROVALS_NAMESPACE), (docs): ReadonlyArray<Section> => {
        const waiting = docs
          .flatMap((doc) => {
            const request = Option.getOrUndefined(decodeRequest(doc.body));
            return request === undefined ? [] : [{ id: doc.key, request }];
          })
          .filter(
            ({ request }) =>
              request.status === "pending" &&
              (request.expiresAt === undefined || ctx.now < request.expiresAt),
          )
          .toSorted((a, b) => a.request.requestedAt - b.request.requestedAt);
        if (waiting.length === 0) return [];
        return [
          {
            title: WAITING_SECTION_TITLE,
            body: [
              ...waiting.map(
                ({ id, request }) => `- ${id}: ${describe(request)} (${waitingFor(request)})`,
              ),
              "Do not request these again. The outcome arrives as a new event.",
            ].join("\n"),
          },
        ];
      }),
    handle: {
      [APPROVAL]: (events, ctx) =>
        Effect.gen(function* () {
          const verdicts: Array<Verdict> = [];
          for (const event of events) verdicts.push(yield* answer(event, ctx));
          const reactTo = verdicts.filter((verdict) => verdict.acted);
          // Committed without the brain, so a brain failure can never run an approved tool twice;
          // the brain hears the outcome in a run of its own.
          if (reactTo.length > 0)
            report(
              ctx,
              reactTo.map((verdict) => verdict.line),
              "owner",
            );
          const handling: Handling = {
            _tag: "Skip",
            summary: `${APPROVAL}: ${verdicts.map((verdict) => verdict.line).join("; ")}`,
          };
          return handling;
        }),
      [APPROVAL_RESULT]: (events) =>
        Effect.sync((): Handling => {
          // Only this capability writes these, for what the owner allowed or let go ahead; no tool
          // inserts this kind, so one from outside is forged.
          const lines = events.flatMap((event) =>
            event.provenance !== "outside" && event.text !== undefined ? [event.text] : [],
          );
          return lines.length === 0
            ? { _tag: "Skip", summary: `${APPROVAL_RESULT}: ignored, it came from outside` }
            : {
                _tag: "Run",
                instruction: [...lines, OUTCOME_GOES_TO_OWNER].join("\n"),
                deliver: true,
              };
        }),
      [APPROVAL_AUTO]: (events, ctx) =>
        Effect.gen(function* () {
          const lines: Array<string> = [];
          for (const event of events) {
            const line = yield* proceed(event, ctx);
            if (line !== undefined) lines.push(line);
          }
          // Skipped like an explicit approval, so a brain failure can never run the tool twice.
          if (lines.length > 0) report(ctx, lines, "self");
          const handling: Handling = {
            _tag: "Skip",
            summary: `${APPROVAL_AUTO}: ${lines.length === 0 ? "nothing was due" : lines.join("; ")}`,
          };
          return handling;
        }),
      [APPROVAL_EXPIRED]: (events, ctx) =>
        Effect.gen(function* () {
          const lines: Array<string> = [];
          for (const event of events) {
            const line = yield* expire(event, ctx);
            if (line !== undefined) lines.push(line);
          }
          const handling: Handling =
            lines.length === 0
              ? { _tag: "Skip" }
              : {
                  _tag: "Run",
                  instruction: [...lines, TEXT_GOES_TO_OWNER].join("\n"),
                  deliver: true,
                };
          return handling;
        }),
    },
  };
};
