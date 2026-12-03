import { type BrainCause, brainCause } from "@folio/bot-effect-ai";
import type { AssistantDoc, AssistantEvent, AssistantMessage, AssistantRun } from "@folio/db";

// The conversation as the owner reads it: their letters and the assistant's messages in one
// timeline. Pure, so ordering and paging are tested without a database.

/** Why a letter went unanswered, by kind only: the provider's own words never reach the page. */
interface LetterFailure {
  /** `internal` is anything the model provider didn't cause (a crash, a restart). */
  readonly cause: BrainCause | "internal";
  /** When it is tried again; null when it won't be. */
  readonly retryAt: number | null;
}

/** A request the owner (or the clock) already settled, shown where the notice that asked for it was. */
interface SettledApproval {
  readonly id: string;
  readonly tool: string;
  readonly args: string;
  /** `proceeded`: an "unless you object" request that ran because nobody did. */
  readonly status: "approved" | "denied" | "expired" | "proceeded";
  readonly decidedAt: number;
  /** Whether what ran worked; null when nothing ran. */
  readonly ok: boolean | null;
}

export type ConversationItem =
  | {
      readonly kind: "letter";
      readonly id: string;
      readonly at: number;
      readonly text: string;
      /** `pending` until a run took it; `dead` / `cancelled` when it was never answered. */
      readonly status: AssistantEvent["status"];
      readonly model: string | null;
      readonly failure: LetterFailure | null;
      /** Written in private mode: nothing of it reaches the assistant's memory. */
      readonly private: boolean;
      /** How many secrets were cut out of it before it was stored. */
      readonly secretsRemoved: number;
    }
  | {
      readonly kind: "message";
      readonly id: string;
      readonly at: number;
      readonly text: string;
      readonly status: AssistantMessage["status"];
      /** Written by the system (a failure notice, a refusal), not by the assistant. */
      readonly system: boolean;
      readonly reply: boolean;
      /** The system notice of a request that is settled: the page shows the decision in its place. */
      readonly approval: SettledApproval | null;
      readonly private: boolean;
    };

/** Letters before replies at the same millisecond: a reply never precedes what it answers. */
const KIND_ORDER = { letter: 0, message: 1 } as const;

const causeOf = (error: string | undefined): BrainCause | "internal" =>
  (error === undefined ? undefined : brainCause(error)) ?? "internal";

const letterFailure = (
  event: AssistantEvent,
  runs: ReadonlyArray<AssistantRun>,
): LetterFailure | null => {
  if (event.status === "dead") return { cause: causeOf(event.reason), retryAt: null };
  // Tried and put back with a later due time: the failed run says why.
  if (event.status !== "pending" || event.attempts === 0 || event.claimedAt !== undefined)
    return null;
  const failed = runs.find((run) => run.eventIds.includes(event.id));
  if (failed?.status !== "failed") return null;
  return { cause: causeOf(failed.error), retryAt: event.dueAt };
};

const REQUEST_ID = /^Request id: (\S+)$/m;

/** What an owner's letter carries besides its text. */
export interface LetterPayload {
  readonly secretsRemoved: number;
}

const secretsRemovedFrom = (payload: unknown): number => {
  const count = (payload as Partial<LetterPayload> | null | undefined)?.secretsRemoved;
  return typeof count === "number" && count > 0 ? count : 0;
};

export const conversationItems = (
  letters: ReadonlyArray<AssistantEvent>,
  messages: ReadonlyArray<AssistantMessage>,
  page: { readonly before?: number | undefined; readonly limit: number },
  context: {
    /** Newest first, as the store lists them. */
    readonly runs?: ReadonlyArray<AssistantRun>;
    readonly approvals?: ReadonlyArray<AssistantDoc>;
  } = {},
): ConversationItem[] => {
  const runs = context.runs ?? [];
  const settled = new Map(
    settledApprovals(context.approvals ?? []).map((approval) => [approval.id, approval]),
  );
  const all: ConversationItem[] = [
    ...letters.map(
      (event): ConversationItem => ({
        kind: "letter",
        id: event.id,
        at: event.createdAt,
        text: event.text ?? "",
        status: event.status,
        model: event.model ?? null,
        failure: letterFailure(event, runs),
        private: event.private === true,
        secretsRemoved: secretsRemovedFrom(event.payload),
      }),
    ),
    // A dropped message never reached the owner.
    ...messages
      .filter((message) => message.status !== "dropped")
      .map((message): ConversationItem => {
        const requestId = message.system === true ? REQUEST_ID.exec(message.text)?.[1] : undefined;
        return {
          kind: "message",
          id: message.id,
          at: message.sentAt ?? message.createdAt,
          text: message.text,
          status: message.status,
          system: message.system === true,
          reply: message.reply,
          approval: (requestId && settled.get(requestId)) || null,
          private: message.private === true,
        };
      }),
  ];
  const ordered = all.toSorted((a, b) => a.at - b.at || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  const { before } = page;
  const window = before === undefined ? ordered : ordered.filter((item) => item.at < before);
  return window.slice(-page.limit);
};

export interface PendingApproval {
  readonly id: string;
  readonly tool: string;
  /** The arguments the assistant wants to call the tool with, as JSON. */
  readonly args: string;
  readonly requestedAt: number;
  /** The last moment the owner can approve an `ask` request. */
  readonly expiresAt: number | null;
  /** When an "unless you object" request runs by itself; null for one that waits for a yes. */
  readonly proceedsAt: number | null;
}

/**
 * A run ends before its reply is sent, so the page must say a message is about to arrive or the
 * client stops looking. One held for later (quiet hours) is not due and doesn't count.
 */
export const replyOnItsWay = (
  messages: ReadonlyArray<Pick<AssistantMessage, "status" | "dueAt">>,
  now: number,
): boolean =>
  messages.some(
    (message) =>
      message.status === "sending" || (message.status === "pending" && message.dueAt <= now),
  );

interface RequestBody {
  readonly tool?: unknown;
  readonly args?: unknown;
  readonly status?: unknown;
  readonly requestedAt?: unknown;
  readonly expiresAt?: unknown;
  readonly mode?: unknown;
  readonly autoAt?: unknown;
  readonly outcome?: { readonly ok?: unknown } | undefined;
}

// The bodies are the approval capability's own JSON.
const requestsOf = (docs: ReadonlyArray<AssistantDoc>) =>
  docs.flatMap((doc) => {
    try {
      const body = JSON.parse(doc.body) as RequestBody;
      return typeof body.tool === "string" ? [{ doc, body, tool: body.tool }] : [];
    } catch {
      return [];
    }
  });

/** Requests still waiting on the owner. */
export const pendingApprovals = (docs: ReadonlyArray<AssistantDoc>): PendingApproval[] =>
  requestsOf(docs).flatMap(({ doc, body, tool }) =>
    body.status === "pending"
      ? [
          {
            id: doc.key,
            tool,
            args: JSON.stringify(body.args ?? {}),
            requestedAt: typeof body.requestedAt === "number" ? body.requestedAt : doc.updatedAt,
            expiresAt: typeof body.expiresAt === "number" ? body.expiresAt : null,
            proceedsAt:
              body.mode === "auto" && typeof body.autoAt === "number" ? body.autoAt : null,
          },
        ]
      : [],
  );

const SETTLED = new Set<unknown>(["approved", "denied", "expired", "proceeded"]);

// The request is rewritten only when it settles, so its last write is when that happened.
const settledApprovals = (docs: ReadonlyArray<AssistantDoc>): SettledApproval[] =>
  requestsOf(docs).flatMap(({ doc, body, tool }) =>
    SETTLED.has(body.status)
      ? [
          {
            id: doc.key,
            tool,
            args: JSON.stringify(body.args ?? {}),
            status: body.status as SettledApproval["status"],
            decidedAt: doc.updatedAt,
            ok: typeof body.outcome?.ok === "boolean" ? body.outcome.ok : null,
          },
        ]
      : [],
  );
