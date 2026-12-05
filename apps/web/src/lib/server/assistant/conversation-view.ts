import { CONVERSATION, FIRST_RUN, MESSAGE, type RunStatus, type TimelineEntry } from "@folio/bot";
import { type BrainCause, brainCause } from "@folio/bot-effect-ai";
import type {
  AssistantDoc,
  AssistantEvent,
  AssistantFileInfo,
  AssistantMessage,
  AssistantRun,
} from "@folio/db";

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
      /** The files attached to it, as paths among the assistant's files. */
      readonly files: ReadonlyArray<string>;
      /** How many secrets were cut out of it before it was stored. */
      readonly secretsRemoved: number;
      /** A run has taken it: it is being answered, not waiting its turn. */
      readonly claimed: boolean;
      /** The channel it came through (`telegram`); null when written here. */
      readonly channel: string | null;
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
      /** The channel it went to (`email`, `telegram`, `webhook`); null when said here. */
      readonly channel: string | null;
    }
  | {
      /** A heading where the talk turns to something else; the assistant names it. */
      readonly kind: "topic";
      readonly id: string;
      readonly at: number;
      readonly text: string;
    }
  | {
      /** What one run did: the tools it used, and for a run it started itself, that it ran at all. */
      readonly kind: "run";
      readonly id: string;
      readonly at: number;
      readonly endedAt: number;
      /** The event kind that started it (`message`, `wake`, `first-run`, `dream`…). */
      readonly trigger: string;
      /** Started by the assistant itself, not by the owner's letter. */
      readonly self: boolean;
      readonly status: RunStatus;
      readonly calls: ReadonlyArray<RunCall>;
      /** Paths of the files it wrote for the owner that are still as it left them. */
      readonly made: ReadonlyArray<string>;
      /** Messages of its own it sent; zero is "nothing to tell you". */
      readonly said: number;
      readonly note: string | null;
      readonly private: boolean;
    };

/** One call a run made, as the owner reads it: arguments and result as kept JSON, cut when long. */
interface RunCall {
  readonly name: string;
  readonly ok: boolean;
  readonly args: string | null;
  readonly result: string | null;
}

/** Letters before what was done about them, and that before the reply, at the same millisecond. */
const KIND_ORDER = { topic: -1, letter: 0, run: 1, message: 2 } as const;

/** What woke a run: the owner's letter, or the assistant itself (a wake-up, its introduction, a dream). */
const runItem = (entry: TimelineEntry, made: ReadonlyArray<string>): ConversationItem => ({
  kind: "run",
  id: `run:${entry.runId}:${entry.at}`,
  at: entry.at,
  endedAt: entry.endedAt,
  trigger: entry.kind,
  self: !(entry.kind === MESSAGE && entry.provenance === "owner"),
  status: entry.status,
  calls: entry.toolCalls.map((call) => ({
    name: call.name,
    ok: call.ok,
    args: call.args ?? null,
    result: call.result ?? null,
  })),
  made,
  said: entry.sent.filter((message) => !message.system).length,
  // Its note to self says what a run that sent nothing made of what it saw; a private one says nothing.
  note: entry.private ? null : entry.summary,
  private: entry.private,
});

/**
 * A run shows in the thread when the owner has something to see in it: what it used, or that it
 * woke by itself. A reply that used no tool is just the reply, and so is the introduction.
 */
const shownRun = (entry: TimelineEntry): boolean =>
  entry.toolCalls.length > 0 ||
  !((entry.kind === MESSAGE && entry.provenance === "owner") || entry.kind === FIRST_RUN);

/** Its own notes and methods: not something it made for the owner. */
const OWN_FOLDERS = ["memory/", "skills/"] as const;

/**
 * The files each run left for the owner, by the run's start. A file is stamped with the start of
 * the run that wrote it, so no tool has to be known by name, and a file written again belongs to
 * the later run only.
 */
const madeByRun = (files: ReadonlyArray<AssistantFileInfo>): Map<number, string[]> => {
  const made = new Map<number, string[]>();
  for (const file of files) {
    if (file.provenance === "owner") continue;
    if (OWN_FOLDERS.some((folder) => file.path.startsWith(folder))) continue;
    made.set(file.updatedAt, [...(made.get(file.updatedAt) ?? []), file.path]);
  }
  return made;
};

/**
 * A heading above the first letter of each run whose topic differs from the run before it. A run
 * that names none (a silent look, a private exchange) neither continues a topic nor ends one.
 */
const topicItems = (timeline: ReadonlyArray<TimelineEntry>): ConversationItem[] => {
  const items: ConversationItem[] = [];
  let current: string | undefined;
  for (const entry of timeline.toSorted((a, b) => a.at - b.at)) {
    if (entry.topic === undefined || entry.topic === current) continue;
    current = entry.topic;
    items.push({
      kind: "topic",
      id: `topic:${entry.runId}`,
      at: Math.min(entry.at, ...entry.letters.map((letter) => letter.at)),
      text: entry.topic,
    });
  }
  return items;
};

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

const elsewhere = (place: string | undefined): string | null =>
  place === undefined || place === CONVERSATION ? null : place;

const REQUEST_ID = /^Request id: (\S+)$/m;

/** What an owner's letter carries besides its text. */
export interface LetterPayload {
  readonly secretsRemoved?: number;
  /** The files attached to it, as paths among the assistant's files. */
  readonly files?: ReadonlyArray<string>;
}

/**
 * How a letter tells the assistant what came with it: one closing line in its text, since the
 * text is all a run reads. The thread takes the line off again and shows the files instead.
 */
export const attachedNote = (files: ReadonlyArray<string>): string =>
  files.length === 0 ? "" : `\n\n[Attached files, read them with read_file: ${files.join(", ")}]`;

const filesOf = (payload: unknown): ReadonlyArray<string> => {
  const files = (payload as LetterPayload | null | undefined)?.files;
  return Array.isArray(files) ? files.filter((file) => typeof file === "string") : [];
};

/** The letter's own words: its text without the line that names its attachments. */
const wordsOf = (text: string, files: ReadonlyArray<string>): string => {
  const note = attachedNote(files);
  return note !== "" && text.endsWith(note) ? text.slice(0, -note.length) : text;
};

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
    /** The assistant's timeline, newest first, as `readTimeline` reads it. */
    readonly timeline?: ReadonlyArray<TimelineEntry>;
    /** The assistant's files as they are now. */
    readonly files?: ReadonlyArray<AssistantFileInfo>;
  } = {},
): ConversationItem[] => {
  const runs = context.runs ?? [];
  const settled = new Map(
    settledApprovals(context.approvals ?? []).map((approval) => [approval.id, approval]),
  );
  const made = madeByRun(context.files ?? []);
  const all: ConversationItem[] = [
    ...letters.map(
      (event): ConversationItem => ({
        kind: "letter",
        id: event.id,
        at: event.createdAt,
        text: wordsOf(event.text ?? "", filesOf(event.payload)),
        files: filesOf(event.payload),
        status: event.status,
        model: event.model ?? null,
        failure: letterFailure(event, runs),
        private: event.private === true,
        secretsRemoved: secretsRemovedFrom(event.payload),
        claimed: event.claimedAt !== undefined,
        channel: elsewhere(event.source),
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
          channel: elsewhere(message.to),
        };
      }),
    ...topicItems(context.timeline ?? []),
    ...(context.timeline ?? [])
      .filter(shownRun)
      .map((entry) => runItem(entry, (made.get(entry.at) ?? []).toSorted())),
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
