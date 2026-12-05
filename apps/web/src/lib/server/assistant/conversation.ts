import { CONVERSATION, FIRST_RUN, MAIN_THREAD, MESSAGE, readTimeline } from "@folio/bot";
import {
  APPROVALS_NAMESPACE,
  answerApproval,
  pathProblem,
  redactSecrets,
} from "@folio/bot/capabilities";
import { parseModelRef } from "@folio/bot-effect-ai";
import { Database, InvalidInput } from "@folio/db";
import { Clock, Effect, Option } from "effect";
import { z } from "zod";
import { UPLOADS_DIR } from "@/lib/core/assistant-attachment";
import { wakeCurrentAssistant } from "@/lib/server/runtime";
import { serverFn } from "@/lib/server/server-fn";
import {
  attachedNote,
  conversationItems,
  type LetterPayload,
  pendingApprovals,
  replyOnItsWay,
} from "./conversation-view";
import { OWNER_PAUSE_REASON } from "./readiness";
import { asHandlerFailure, isWorking, readyAssistant } from "./state";
import { CURRENT_USER, currentUserTimelineStore } from "./store";

// The owner's side of the conversation: writing to the assistant, reading the thread, answering its
// requests, pausing it. Reads come straight from the store, so reading never wakes an assistant.
// The thread shows what each run did, so it reads the timeline the way `getTimeline` does.

const TEXT_MAX_CHARS = 8_000;
const NOTE_MAX_CHARS = 2_000;
const MAX_ATTACHED_FILES = 5;
const PAGE_DEFAULT = 50;
const PAGE_MAX = 200;
/** Recent runs, read for why a letter waits on a retry: a waiting letter's failed run is among the latest. */
const RUNS_FOR_FAILURES = 20;
/** Runs whose doings the thread shows; older ones are in the timeline, not the thread. */
const THREAD_RUNS = 500;

export const SendMessageInput = z.object({
  text: z.string().trim().min(1).max(TEXT_MAX_CHARS),
  model: z
    .string()
    .refine((ref) => Option.isSome(parseModelRef(ref)), "not a model reference")
    .optional(),
  /** Private mode: the assistant answers without reading or keeping memories. */
  private: z.boolean().optional(),
  /** Files the owner attached, already saved among the assistant's files under `uploads/`. */
  files: z
    .array(z.string().refine((path) => path.startsWith(UPLOADS_DIR) && !pathProblem(path)))
    .max(MAX_ATTACHED_FILES)
    .optional(),
});

/**
 * Queues the owner's letter and wakes the assistant to answer it now. A secret in it is cut out
 * before anything is stored; a letter outside private mode erases the private exchanges before it.
 */
export const handleSendMessage = serverFn("sendMessage")(function* (
  data: z.infer<typeof SendMessageInput>,
) {
  const bot = yield* readyAssistant;
  const id = `owner:${crypto.randomUUID()}`;
  const { text, removed } = redactSecrets(data.text);
  const store = (yield* Database).assistant;
  // A private run reads no files, so nothing can come with a private letter.
  const files = data.private === true ? [] : (data.files ?? []);
  for (const path of files)
    if ((yield* store.file(path)) === undefined)
      return yield* new InvalidInput({ what: "file", why: "not found" });
  if (data.private !== true) yield* store.erasePrivate();
  yield* bot.receive({
    id,
    provenance: "owner",
    kind: MESSAGE,
    text: `${text}${attachedNote(files)}`,
    source: CONVERSATION,
    model: data.model,
    private: data.private,
    ...((removed > 0 || files.length > 0) && {
      payload: {
        ...(removed > 0 && { secretsRemoved: removed }),
        ...(files.length > 0 && { files }),
      } satisfies LetterPayload,
    }),
  });
  yield* wakeCurrentAssistant;
  return { id };
}, asHandlerFailure);

export const GetConversationInput = z
  .object({
    before: z.number().optional(),
    limit: z.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT),
  })
  .default({ limit: PAGE_DEFAULT });

export const handleGetConversation = serverFn("getConversation")(function* (
  data: z.infer<typeof GetConversationInput>,
) {
  const store = (yield* Database).assistant;
  const now = yield* Clock.currentTimeMillis;
  const timelineStore = yield* currentUserTimelineStore;
  const [letters, messages, approvals, runs, introduction, timeline, files] = yield* Effect.all([
    store.events({ kind: MESSAGE, thread: MAIN_THREAD }),
    store.messages({ thread: MAIN_THREAD }),
    store.docs(APPROVALS_NAMESPACE),
    store.runs(RUNS_FOR_FAILURES),
    store.events({ kind: FIRST_RUN }),
    readTimeline(timelineStore, CURRENT_USER, THREAD_RUNS),
    store.files(),
  ]);
  const working = yield* isWorking;
  const ownLetters = letters.filter((event) => event.provenance === "owner");
  const pending = ownLetters.filter((event) => event.status === "pending");
  // Owed until its first run ends: the host creates the assistant (and that run) on its next tick.
  const introducing =
    introduction.length === 0
      ? messages.length === 0
      : introduction.some((event) => event.status === "pending" && event.dueAt <= now);
  return {
    items: conversationItems(ownLetters, messages, data, { runs, approvals, timeline, files }),
    // The introduction is owed as much as a reply: nobody asked, but the owner is waiting for it.
    running: pending.some((event) => event.claimedAt !== undefined) || introducing,
    waiting: pending.filter((event) => event.claimedAt === undefined).length,
    /** A run is in progress, whatever started it: what the owner writes now waits behind it. */
    working,
    delivering: replyOnItsWay(messages, now),
    approvals: pendingApprovals(approvals),
  };
}, asHandlerFailure);

export const AnswerApprovalInput = z.object({
  id: z.string().min(1),
  decision: z.enum(["approve", "deny"]),
  note: z.string().trim().max(NOTE_MAX_CHARS).optional(),
});

export const handleAnswerApproval = serverFn("answerApproval")(function* (
  data: z.infer<typeof AnswerApprovalInput>,
) {
  const bot = yield* readyAssistant;
  const result = yield* bot.receive(answerApproval(data.id, data.decision, data.note));
  yield* wakeCurrentAssistant;
  return { result };
}, asHandlerFailure);

export const handlePauseAssistant = serverFn("pauseAssistant")(function* () {
  const bot = yield* readyAssistant;
  yield* bot.pause(OWNER_PAUSE_REASON);
  return { paused: true };
}, asHandlerFailure);

export const handleResumeAssistant = serverFn("resumeAssistant")(function* () {
  const bot = yield* readyAssistant;
  yield* bot.resume;
  yield* wakeCurrentAssistant;
  return { paused: false };
}, asHandlerFailure);

export const GetTimelineInput = z
  .object({ limit: z.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT) })
  .default({ limit: PAGE_DEFAULT });

/** The assistant's life, newest first: what woke it, what it made of it, what it said. */
export const handleGetTimeline = serverFn("getTimeline")(function* (
  data: z.infer<typeof GetTimelineInput>,
) {
  const store = yield* currentUserTimelineStore;
  return yield* readTimeline(store, CURRENT_USER, data.limit);
}, asHandlerFailure);
