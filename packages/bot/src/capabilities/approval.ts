import { Effect, Option, Schema } from "effect";
import type { Inbound } from "../bot";
import type { Capability, Handling, RunContext } from "../capability";
import { type BotTool, type StoreError, ToolError } from "../ports";
import type { BotEvent, Section } from "../types";
import { makeLocalTime } from "./local-time";

export const APPROVALS_NAMESPACE = "approvals";
export const APPROVAL = "approval";
export const APPROVAL_EXPIRED = "approval-expired";
export const APPROVAL_RESULT = "approval-result";
export const WAITING_FOR_OWNER = "waiting for the owner";

const HOUR_MS = 3_600_000;
export const DEFAULT_APPROVAL_EXPIRY_MS = 24 * HOUR_MS;
export const DEFAULT_APPROVAL_TIME_ZONE = "UTC";

export interface ApprovalConfig {
  /** How long the owner has to answer before a request is closed unanswered. */
  readonly expiryMs: number;
  /** IANA zone the expiry time is written in, for the owner and the brain alike. */
  readonly timeZone: string;
}

export const DEFAULT_APPROVAL_CONFIG: ApprovalConfig = {
  expiryMs: DEFAULT_APPROVAL_EXPIRY_MS,
  timeZone: DEFAULT_APPROVAL_TIME_ZONE,
};

export type ApprovalDecision = "approve" | "deny";

const Outcome = Schema.Struct({ ok: Schema.Boolean, detail: Schema.String });

const Request = Schema.Struct({
  tool: Schema.String,
  args: Schema.optional(Schema.Unknown),
  status: Schema.Literals(["pending", "approved", "denied", "expired"]),
  requestedAt: Schema.Number,
  expiresAt: Schema.Number,
  thread: Schema.String,
  outcome: Schema.optional(Outcome),
});
type Request = typeof Request.Type;

const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Request));
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String, decision: Schema.Literals(["approve", "deny"]) }),
);
const decodeExpiry = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));

const toJson = Option.liftThrowable((value: unknown): string | undefined => JSON.stringify(value));
const render = (value: unknown): string => Option.getOrUndefined(toJson(value)) ?? String(value);

const ORIGINAL = Symbol("approval/original");
interface Guarded extends BotTool {
  readonly [ORIGINAL]: BotTool;
}
const isGuarded = (tool: BotTool): tool is Guarded => ORIGINAL in tool;

const describe = (request: Request): string =>
  `"${request.tool}" with arguments ${render(request.args ?? {})}`;

const readRequest = (ctx: RunContext, id: string): Effect.Effect<Request | undefined, StoreError> =>
  Effect.map(ctx.doc(APPROVALS_NAMESPACE, id), (doc) =>
    doc === undefined ? undefined : Option.getOrUndefined(decodeRequest(doc.body)),
  );

const writeRequest = (ctx: RunContext, id: string, request: Request) =>
  ctx.draft.putDoc(APPROVALS_NAMESPACE, id, JSON.stringify(request));

/** The owner's answer to a request. A second answer to the same request is a duplicate delivery. */
export const answerApproval = (id: string, decision: ApprovalDecision): Inbound => ({
  id: `${APPROVAL}:${id}`,
  kind: APPROVAL,
  provenance: "owner",
  payload: { id, decision },
});

interface Verdict {
  /** Whether the brain has something to react to. */
  readonly acted: boolean;
  readonly line: string;
}

const ignored = (line: string): Verdict => ({ acted: false, line });
const acted = (line: string): Verdict => ({ acted: true, line });

const answer = (event: BotEvent, ctx: RunContext): Effect.Effect<Verdict, StoreError> =>
  Effect.gen(function* () {
    if (event.provenance !== "owner")
      return ignored("an answer that did not come from the owner was ignored");
    const payload = decodeAnswer(event.payload);
    if (Option.isNone(payload)) return ignored("a malformed answer was ignored");
    const { id, decision } = payload.value;
    const request = yield* readRequest(ctx, id);
    if (request === undefined) return ignored(`there is no request ${id}`);
    if (request.status !== "pending") return ignored(`request ${id} was already ${request.status}`);
    // The owner's answer outranks the bot's own expiry event, so it can arrive first after the deadline.
    if (ctx.now >= request.expiresAt) {
      yield* writeRequest(ctx, id, { ...request, status: "expired" });
      return ignored(`request ${id} had expired`);
    }
    const what = describe(request);
    if (decision === "deny") {
      yield* writeRequest(ctx, id, { ...request, status: "denied" });
      return acted(
        `Your owner declined request ${id}: ${what}. It was not run. Do not try it again unless they ask.`,
      );
    }
    const tool = ctx.allTools().find((candidate) => candidate.name === request.tool);
    const outcome =
      tool === undefined || !isGuarded(tool)
        ? { ok: false, detail: "the tool is no longer available" }
        : yield* tool[ORIGINAL].execute(request.args).pipe(
            Effect.map((value) => ({ ok: true, detail: render(value) })),
            Effect.catchTag("bot/ToolError", (error) =>
              Effect.succeed({ ok: false, detail: error.reason }),
            ),
          );
    yield* writeRequest(ctx, id, { ...request, status: "approved", outcome });
    return acted(
      outcome.ok
        ? `Your owner approved request ${id}: ${what}. It ran and returned: ${outcome.detail}`
        : `Your owner approved request ${id}: ${what}. It ran and failed: ${outcome.detail}`,
    );
  });

/** The line the brain reads when a request ran out unanswered; nothing when it was answered. */
const expire = (event: BotEvent, ctx: RunContext): Effect.Effect<string | undefined, StoreError> =>
  Effect.gen(function* () {
    // Only the bot's own timer may close a request; a forged one from outside must not.
    if (event.provenance !== "self") return undefined;
    const payload = decodeExpiry(event.payload);
    if (Option.isNone(payload)) return undefined;
    const { id } = payload.value;
    const request = yield* readRequest(ctx, id);
    if (request?.status !== "pending") return undefined;
    yield* writeRequest(ctx, id, { ...request, status: "expired" });
    return `Request ${id} expired without an answer from your owner: ${describe(request)}. It was not run. Your owner has not been told; decide whether it is worth telling them or asking again.`;
  });

/**
 * It asks before acting. A tool marked `needsApproval` becomes a request to the owner; the run
 * ends there, and the owner's answer (`answerApproval`) is a new event that runs the tool.
 *
 * List it after every capability whose tools it guards: it only sees the tools gathered before it.
 */
export const approval = (config: Partial<ApprovalConfig> = {}): Capability => {
  const { expiryMs, timeZone } = { ...DEFAULT_APPROVAL_CONFIG, ...config };
  const local = makeLocalTime(timeZone);

  const guard = (tool: BotTool, ctx: RunContext, nextId: () => string): Guarded => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    // A request is itself a message to the owner, so outside data must not be able to cause one.
    outside: false,
    needsApproval: false,
    [ORIGINAL]: tool,
    execute: (args) =>
      Effect.gen(function* () {
        if (Option.isNone(toJson(args)))
          return yield* new ToolError({ reason: "the arguments cannot be stored as JSON" });
        const id = nextId();
        const request: Request = {
          tool: tool.name,
          args,
          status: "pending",
          requestedAt: ctx.now,
          expiresAt: ctx.now + expiryMs,
          thread: ctx.trigger.thread,
        };
        yield* writeRequest(ctx, id, request);
        ctx.draft.send({
          text: [
            `I need your approval to run ${describe(request)}.`,
            `Request id: ${id}`,
            `It will not run unless you approve before ${local.format(request.expiresAt)}.`,
          ].join("\n"),
          system: true,
        });
        ctx.draft.insertEvent({
          id: `${id}:expiry`,
          kind: APPROVAL_EXPIRED,
          dueAt: request.expiresAt,
          thread: request.thread,
          provenance: "self",
          payload: { id },
        });
        return {
          status: WAITING_FOR_OWNER,
          id,
          message:
            "The request has already been sent to your owner. Do not repeat it or announce it; end your turn. Their answer arrives as a new event.",
        };
      }),
  });

  return {
    name: "approval",
    tools: (tools, ctx) => {
      let requests = 0;
      const nextId = () => `${ctx.runId}:a${++requests}`;
      return tools.map((tool) => (tool.needsApproval === true ? guard(tool, ctx, nextId) : tool));
    },
    recall: (ctx) =>
      Effect.map(ctx.docs(APPROVALS_NAMESPACE), (docs): ReadonlyArray<Section> => {
        const waiting = docs
          .flatMap((doc) => {
            const request = Option.getOrUndefined(decodeRequest(doc.body));
            return request === undefined ? [] : [{ id: doc.key, request }];
          })
          .filter(({ request }) => request.status === "pending" && ctx.now < request.expiresAt)
          .toSorted((a, b) => a.request.requestedAt - b.request.requestedAt);
        if (waiting.length === 0) return [];
        return [
          {
            title: "Waiting for your owner's approval",
            body: [
              ...waiting.map(
                ({ id, request }) =>
                  `- ${id}: ${describe(request)} (expires ${local.format(request.expiresAt)})`,
              ),
              "Do not ask again for these. The answer arrives as a new event.",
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
            ctx.draft.insertEvent({
              kind: APPROVAL_RESULT,
              dueAt: ctx.now,
              thread: ctx.trigger.thread,
              text: reactTo.map((verdict) => verdict.line).join("\n"),
              provenance: "owner",
            });
          const handling: Handling = {
            _tag: "Skip",
            summary: `${APPROVAL}: ${verdicts.map((verdict) => verdict.line).join("; ")}`,
          };
          return handling;
        }),
      [APPROVAL_RESULT]: (events) =>
        Effect.sync((): Handling => {
          // Only this capability writes these, as `owner`, for an answer the owner gave; anything else is forged.
          const lines = events.flatMap((event) =>
            event.provenance === "owner" && event.text !== undefined ? [event.text] : [],
          );
          return lines.length === 0
            ? { _tag: "Skip", summary: `${APPROVAL_RESULT}: ignored, not from the owner` }
            : { _tag: "Run", instruction: lines.join("\n") };
        }),
      [APPROVAL_EXPIRED]: (events, ctx) =>
        Effect.gen(function* () {
          const lines: Array<string> = [];
          for (const event of events) {
            const line = yield* expire(event, ctx);
            if (line !== undefined) lines.push(line);
          }
          const handling: Handling =
            lines.length === 0 ? { _tag: "Skip" } : { _tag: "Run", instruction: lines.join("\n") };
          return handling;
        }),
    },
  };
};
