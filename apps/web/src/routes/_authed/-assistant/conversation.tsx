import {
  Button,
  Citations,
  CopyButton,
  cn,
  Message,
  MessageBubble,
  MessageBubbleContent,
  MessageContent,
  MessageFooter,
  MessageGroup,
  MessageHeader,
  MessageMarker,
  MessageScroller,
  Skeleton,
  toast,
} from "@folio/ui";
import { Globe2 } from "@folio/ui/icons";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseInfiniteQuery,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { motion, useReducedMotion } from "motion/react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import {
  IntlProvider,
  useFormatter,
  useLocale,
  useMessages,
  useNow,
  useTranslations,
} from "use-intl";
import { Sensitive } from "@/components/sensitive";
import {
  ATTACHMENT_MAX_BYTES,
  attachmentProblem,
  uploadPathOf,
} from "@/lib/core/assistant-attachment";
import { chartOf, withoutOpenChart } from "@/lib/core/assistant-chart";
import { sourcesOf } from "@/lib/core/assistant-sources";
import { useAssistantLive } from "@/lib/hooks/use-assistant-live";
import { useBalancePrivacy } from "@/lib/hooks/use-balance-privacy";
import { usePreferCurrency } from "@/lib/hooks/use-prefer-currency";
import {
  type AssistantStatus,
  assistantSettingsQuery,
  assistantStatusQuery,
  browserTimeZone,
  type ConversationItem,
  conversationBusy,
  conversationQuery,
  modelListQuery,
  syncAssistantSettings,
} from "@/lib/queries/assistant";
import {
  createThreadStore,
  type OutgoingLetter,
  pendingLetters,
  sendFailureOf,
  type ThreadStore,
  useThreadState,
} from "@/lib/queries/assistant-thread";
import { POLL_INTERVAL } from "@/lib/queries/constants";
import { invalidateFor } from "@/lib/queries/refresh";
import { answerApproval, saveFile, sendMessage, stopAssistant } from "@/lib/server/assistant";
import { AnswerChart } from "./answer-chart";
import { ApprovalCard, SettledApprovalCard } from "./approval-card";
import { type AssistantView, ViewBody, ViewSwitch } from "./assistant-panel";
import { AttachedFiles } from "./attached-files";
import { Composer } from "./composer";
import {
  bubblesOf,
  threadOf,
  threadTimeZone,
  undelivered,
  withoutAnnouncedApprovals,
  withSecretsWorded,
} from "./conversation-view";
import { MadeCard } from "./made-card";
import { Markdown } from "./markdown";
import { useModelPick } from "./model-pick";
import { LiveRunLine, RunLine } from "./run-line";
import { StatusLine } from "./status-line";

const authedApi = getRouteApi("/_authed");

/** How close to the top of the thread scrolling has to come before earlier messages load. */
const LOAD_EARLIER_PX = 160;
/** An answered request runs a moment later, outside any letter; the thread is watched this long. */
const AFTER_ANSWER_POLL_MS = 30_000;

/** The three dots of someone typing: how far each rises, and how long one round takes. */
const DOT_RISE_PX = -3;
const DOT_ROUND_S = 1.2;
const DOT_STAGGER_S = 0.15;

interface Letter {
  readonly text: string;
  readonly model: string | undefined;
  readonly private: boolean;
  readonly files?: ReadonlyArray<string>;
}

/** Times in the thread and its sheets read in the assistant's zone, never the app's UTC default. */
function ZonedTimes({ children }: { children: ReactNode }) {
  const settings = useQuery(assistantSettingsQuery()).data;
  const locale = useLocale();
  const messages = useMessages();
  const now = useNow();
  return (
    <IntlProvider
      locale={locale}
      messages={messages}
      now={now}
      timeZone={threadTimeZone(settings, browserTimeZone())}
      getMessageFallback={({ key }) => key}
    >
      {children}
    </IntlProvider>
  );
}

export function Conversation({ status }: { status: AssistantStatus }) {
  return (
    <ZonedTimes>
      <Thread status={status} />
    </ZonedTimes>
  );
}

function Thread({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Assistant");
  const tb = useTranslations("Bot");
  const queryClient = useQueryClient();
  const { user } = authedApi.useRouteContext();
  const { currency } = usePreferCurrency();
  const [pollUntil, setPollUntil] = useState(0);
  // Held in the page, which stays alive across tabs: private mode lasts until the owner turns it off.
  const [isPrivate, setPrivate] = useState(false);
  const [view, setView] = useState<AssistantView>("chat");
  const [store] = useState<ThreadStore>(createThreadStore);
  const local = useThreadState(store);
  const live = useAssistantLive(true, (event) => {
    store.dispatch({ type: "live", event });
    if (event.type === "run-started") return invalidateFor(queryClient, "assistant.state");
    if (event.type === "run-ended" || event.type === "message")
      return invalidateFor(queryClient, "assistant.conversation");
  });
  const thread = useSuspenseInfiniteQuery(conversationQuery(pollUntil, live.connected));
  const latest = thread.data.pages[0];
  const busy = conversationBusy(latest);
  // Same key as the page's own read; polling here keeps the status line current while it works.
  useQuery({
    ...assistantStatusQuery(),
    refetchInterval: busy && !live.connected ? POLL_INTERVAL.assistant : false,
  });
  const models = useQuery(modelListQuery());
  const listed = models.data
    ? new Set(models.data.flatMap((group) => group.models.map((model) => model.ref)))
    : undefined;
  const { pick, setPick } = useModelPick(user.id, listed);
  const all = withoutAnnouncedApprovals(
    threadOf(thread.data.pages),
    latest?.approvals.map((approval) => approval.id) ?? [],
  );
  const items = all;
  const outgoing = pendingLetters(local, new Set(all.map((item) => item.id)));
  // A letter on its way is owed an answer as much as one the server lists.
  const sending = outgoing.some((letter) => letter.status !== "failed");
  const liveRun = live.connected ? local.run : null;
  // Its steps are listed in the thread as they happen; the dots only say it has not taken one yet.
  const stepping = (liveRun?.tools.length ?? 0) > 0;
  const working = liveRun !== null || latest?.working === true;
  // The answer as it is written, then held until the refetch that follows the run lists it.
  const writing = !live.connected ? "" : (liveRun?.text ?? (thread.isFetching ? local.said : ""));
  const name = status.name ?? t("assistant");
  const latestAnswer = items.findLast((item) => item.kind === "message")?.id;

  // Between tries nothing is thinking: the letter itself says why it waits and until when.
  const backingOff =
    latest?.running === false &&
    items.some((item) => item.kind === "letter" && item.failure?.retryAt != null);

  const send = useMutation({
    mutationFn: async ({ letter }: { id: string; letter: Letter }) => {
      await syncAssistantSettings(queryClient, currency.code);
      return sendMessage({ data: { ...letter, files: letter.files && [...letter.files] } });
    },
    onSuccess: (result, { id }) => store.dispatch({ type: "sent", id, serverId: result.id }),
    onError: (error, { id }) =>
      store.dispatch({ type: "fail", id, failure: sendFailureOf(error, navigator.onLine) }),
    onSettled: () => invalidateFor(queryClient, "assistant.conversation"),
  });

  function write(letter: Letter) {
    const id = `sending:${crypto.randomUUID()}`;
    store.dispatch({ type: "send", letter: { id, at: Date.now(), ...letter } });
    send.mutate({ id, letter });
  }

  /** Keeps a picked file among the assistant's files; says why when it cannot. */
  async function attach(file: File): Promise<string | undefined> {
    if (file.size > ATTACHMENT_MAX_BYTES) {
      toast.error(t("attachProblem.too-large", { name: file.name }));
      return undefined;
    }
    const content = await file.text();
    const problem = attachmentProblem(file.size, content);
    if (problem !== undefined) {
      toast.error(t(`attachProblem.${problem}`, { name: file.name }));
      return undefined;
    }
    try {
      const saved = await saveFile({ data: { path: uploadPathOf(file.name), content } });
      if (saved.secretsRemoved > 0)
        toast.message(t("secretRemovedMark", { count: saved.secretsRemoved }));
      invalidateFor(queryClient, "assistant.memory");
      return saved.path;
    } catch {
      toast.error(t("attachFailed", { name: file.name }));
      return undefined;
    }
  }

  function retry(letter: OutgoingLetter) {
    store.dispatch({ type: "retry", id: letter.id });
    send.mutate({
      id: letter.id,
      letter: {
        text: letter.text,
        model: letter.model,
        private: letter.private,
        files: letter.files,
      },
    });
  }

  const answer = useMutation({
    mutationFn: (vars: { id: string; decision: "approve" | "deny" }) =>
      answerApproval({ data: vars }),
    onSuccess: () => setPollUntil(Date.now() + AFTER_ANSWER_POLL_MS),
    onError: () => toast.error(t("answerFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.conversation"),
  });

  const stop = useMutation({
    mutationFn: () => stopAssistant(),
    onError: () => toast.error(tb("stopFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.conversation"),
  });

  // Earlier messages load above what is read; the reader's place is kept by holding the distance
  // from the bottom across the insert (the scroller turns the browser's scroll anchoring off).
  const viewportRef = useRef<HTMLElement>(null);
  const fromBottom = useRef<number | null>(null);
  const oldest = items[0]?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when earlier messages land on top
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || fromBottom.current === null) return;
    viewport.scrollTop = viewport.scrollHeight - fromBottom.current;
    fromBottom.current = null;
  }, [oldest]);

  function onScroll(event: React.UIEvent<HTMLElement>) {
    const viewport = event.currentTarget;
    if (viewport.scrollTop > LOAD_EARLIER_PX) return;
    if (!thread.hasNextPage || thread.isFetchingNextPage) return;
    fromBottom.current = viewport.scrollHeight - viewport.scrollTop;
    thread.fetchNextPage();
  }

  const stopButton = working ? (
    <Button
      size="sm"
      variant="outline"
      disabled={stop.isPending}
      onClick={() => stop.mutate()}
      data-slot="stop"
    >
      {tb("stop")}
    </Button>
  ) : null;

  return (
    <div className="flex h-[calc(100dvh-15rem)] flex-col gap-4 lg:h-[calc(100dvh-7rem)]">
      <ViewSwitch view={view} onChange={setView} />
      {view === "chat" ? (
        <>
          <MessageScroller
            className="min-h-0 flex-1"
            viewportRef={viewportRef}
            viewportProps={{ onScroll }}
            busy={busy || liveRun !== null}
            label={name}
            // Bottom-anchored: a short thread sits at the bottom, and what is new appears there.
            contentClassName="flex min-h-full flex-col justify-end gap-6 pt-4"
          >
            {thread.isFetchingNextPage ? (
              <p className="text-center text-muted-foreground text-xs">{t("loadingEarlier")}</p>
            ) : null}
            {items.length === 0 && outgoing.length === 0 && !busy ? (
              <p className="text-center text-muted-foreground text-sm">{t("noMessages")}</p>
            ) : null}
            <MessageGroup spacing="default" className="gap-3">
              {items.map((item) => (
                <ThreadItem
                  key={item.id}
                  item={item}
                  name={name}
                  working={working}
                  latest={item.id === latestAnswer}
                />
              ))}
              {outgoing.map((letter) => (
                <OutgoingItem
                  key={letter.id}
                  letter={letter}
                  working={working}
                  onRetry={() => retry(letter)}
                  onDiscard={() => store.dispatch({ type: "discard", id: letter.id })}
                />
              ))}
              {liveRun ? <LiveRunLine run={liveRun} /> : null}
              {writing === "" ? null : <WritingAnswer text={writing} label={t("writing")} />}
              {latest?.approvals.map((approval) => (
                <ApprovalCard
                  key={approval.id}
                  approval={approval}
                  pending={answer.isPending && answer.variables?.id === approval.id}
                  onAnswer={(decision) => answer.mutate({ id: approval.id, decision })}
                />
              ))}
            </MessageGroup>
            {/* Always there, one row tall: the thinking row coming and going never moves the thread. */}
            <div
              className="flex min-h-12 items-start justify-between gap-3 pb-4"
              data-slot="thread-status"
            >
              {busy && !backingOff && status.state === "paused" ? (
                <p className="text-muted-foreground text-sm" data-slot="held-while-paused">
                  {t("answersWhenResumed")}
                </p>
              ) : liveRun || working || sending || (busy && !backingOff) ? (
                <>
                  {/* The steps it lists and the answer it writes are signs of life already; dots would repeat them. */}
                  {writing === "" && !stepping ? <Thinking label={t("thinking")} /> : <span />}
                  {stopButton}
                </>
              ) : null}
            </div>
          </MessageScroller>
          <StatusLine status={status} />
          <Composer
            groups={models.data ?? []}
            pick={pick}
            defaultModel={status.defaultModel}
            onPick={setPick}
            onSend={(text, files) =>
              write({ text, model: pick, private: isPrivate, ...(files.length > 0 && { files }) })
            }
            onAttach={attach}
            isPrivate={isPrivate}
            onPrivateChange={setPrivate}
            draftOf={user.id}
          />
        </>
      ) : (
        <ViewBody view={view} />
      )}
    </div>
  );
}

/** Someone typing: three dots in a bubble. */
function Thinking({ label }: { label: string }) {
  const still = useReducedMotion();
  return (
    <Message from="assistant" aria-label={label}>
      <MessageContent className="flex-row items-center gap-3">
        <MessageBubble variant="soft">
          <MessageBubbleContent className="flex items-center gap-1 py-1" aria-hidden>
            {[0, 1, 2].map((dot) => (
              <motion.span
                key={dot}
                className="size-1.5 rounded-full bg-muted-foreground"
                animate={still ? undefined : { y: [0, DOT_RISE_PX, 0] }}
                transition={{
                  duration: DOT_ROUND_S,
                  repeat: Number.POSITIVE_INFINITY,
                  delay: dot * DOT_STAGGER_S,
                }}
              />
            ))}
          </MessageBubbleContent>
        </MessageBubble>
      </MessageContent>
    </Message>
  );
}

/** A letter the server has not listed yet: on its way, or never arrived, with why and a retry. */
export function OutgoingItem({
  letter,
  working,
  onRetry,
  onDiscard,
}: {
  letter: OutgoingLetter;
  working: boolean;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  const t = useTranslations("Assistant");
  const tb = useTranslations("Bot");
  // Waiting its turn means a run was already going when it was written; the run this letter itself
  // starts must not flash the mark on and off, which would shake the thread.
  const [behindARun] = useState(working);
  const queued = behindARun && working && letter.status !== "failed";
  return (
    <Message from="user" data-kind="letter" data-outgoing={letter.status}>
      <MessageContent>
        {letter.private || queued ? (
          <MessageHeader className="text-xs">
            {letter.private ? <span data-private>{t("privateMark")}</span> : null}
            {queued ? <span data-queued>{tb("letter.queued")}</span> : null}
          </MessageHeader>
        ) : null}
        <MessageBubble variant="solid">
          <MessageBubbleContent className="whitespace-pre-wrap break-words">
            {letter.text}
          </MessageBubbleContent>
        </MessageBubble>
        <AttachedFiles files={letter.files ?? []} className="justify-end" />
        {letter.status === "failed" && letter.failure ? (
          <MessageFooter className="flex-wrap items-center gap-2 text-xs">
            <span data-failure={letter.failure}>{tb(`letter.failed.${letter.failure}`)}</span>
            <Button size="sm" variant="outline" onClick={onRetry}>
              {tb("letter.retry")}
            </Button>
            <Button size="sm" variant="ghost" onClick={onDiscard}>
              {tb("letter.discard")}
            </Button>
          </MessageFooter>
        ) : null}
      </MessageContent>
    </Message>
  );
}

export function ThreadItem({
  item,
  name,
  working = false,
  latest = false,
}: {
  item: ConversationItem;
  /** The newest answer keeps its actions in view; earlier ones show theirs when pointed at. */
  latest?: boolean;
  /** What the owner calls the assistant; the generic word until they name it. */
  name?: string;
  /** A run is going on: a letter no run has taken waits behind it. */
  working?: boolean;
}) {
  const t = useTranslations("Assistant");
  const tb = useTranslations("Bot");
  const when = useWhen(item.at);
  const format = useFormatter();
  const { hidden } = useBalancePrivacy();
  if (item.kind === "topic")
    return (
      <MessageMarker data-kind="topic" className="mt-4 font-medium text-xs">
        {item.text}
      </MessageMarker>
    );
  if (item.kind === "run")
    return (
      <>
        <RunLine run={item} />
        <MadeCard paths={item.made} />
      </>
    );
  if (item.kind === "message" && item.approval)
    return <SettledApprovalCard approval={item.approval} />;
  if (item.kind === "message" && item.system)
    return (
      <MessageMarker
        data-kind="system"
        className="max-w-md whitespace-pre-wrap rounded-xl px-3 py-2 text-left"
      >
        {item.text}
      </MessageMarker>
    );
  const own = item.kind === "letter";
  const queued = item.kind === "letter" && item.status === "pending" && !item.claimed && working;
  const who = own ? t("you") : (name ?? t("assistant"));
  const marked = queued || item.private || item.channel;
  return (
    <Message
      from={own ? "user" : "assistant"}
      data-kind={own ? "letter" : "message"}
      title={`${who} · ${when}`}
    >
      <MessageContent className="gap-1.5">
        {/* A plain exchange carries no label: who spoke is the side it sits on, when is its title. */}
        {marked ? (
          <MessageHeader className="text-xs">
            {queued ? <span data-queued>{tb("letter.queued")}</span> : null}
            {item.private ? <span data-private>{t("privateMark")}</span> : null}
            {item.channel ? (
              <span data-channel={item.channel}>{t("viaChannel", { channel: item.channel })}</span>
            ) : null}
          </MessageHeader>
        ) : null}
        {/* The assistant talks about the portfolio, so hide balances masks all it says; the
            reader's own words stay readable and stay plain text. */}
        {own ? (
          <MessageBubble variant="solid">
            <MessageBubbleContent className="whitespace-pre-wrap break-words">
              {withSecretsWorded(item.text, t("secretRemoved"))}
            </MessageBubbleContent>
          </MessageBubble>
        ) : (
          <Answer text={item.text} />
        )}
        {item.kind === "letter" ? (
          <AttachedFiles files={item.files} className="justify-end" />
        ) : null}
        {own ? null : <AnswerSources text={item.text} />}
        {/* Copying would put on the clipboard what hide balances keeps off the screen. */}
        {own || hidden ? null : (
          <MessageFooter
            data-slot="message-actions"
            className={cn(
              "transition-opacity",
              !latest &&
                "opacity-0 focus-within:opacity-100 group-hover/message:opacity-100 pointer-coarse:opacity-100",
            )}
          >
            <CopyButton
              value={item.text}
              className="size-7 justify-center border-transparent px-0"
            />
          </MessageFooter>
        )}
        {item.kind === "letter" && item.secretsRemoved > 0 ? (
          <MessageFooter className="text-xs" data-secret-removed>
            {t("secretRemovedMark", { count: item.secretsRemoved })}
          </MessageFooter>
        ) : null}
        {item.kind === "letter" && item.failure ? (
          <MessageFooter className="text-xs" data-failure={item.failure.cause}>
            {item.failure.retryAt === null
              ? t("notAnsweredBecause", { cause: t(`failureCause.${item.failure.cause}`) })
              : // Past its time it waits for the next look (or a resume): a time gone by reads as forgotten.
                item.failure.retryAt <= Date.now()
                ? t("retryingSoonBecause", { cause: t(`failureCause.${item.failure.cause}`) })
                : t("retryingBecause", {
                    cause: t(`failureCause.${item.failure.cause}`),
                    time: format.dateTime(item.failure.retryAt, {
                      hour: "numeric",
                      minute: "2-digit",
                    }),
                  })}
          </MessageFooter>
        ) : undelivered(item) ? (
          <MessageFooter className="text-xs">
            {own ? t("notAnswered") : t("notDelivered")}
          </MessageFooter>
        ) : null}
      </MessageContent>
    </Message>
  );
}

/** What the assistant wrote, one bubble a paragraph; a chart stands on its own, outside any. */
function Answer({ text }: { text: string }) {
  return bubblesOf(text).map((bubble, index) => {
    const chart = chartOf(bubble);
    return chart ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: an answer's paragraphs never reorder
      <AnswerChart key={index} chart={chart} />
    ) : (
      // The assistant talks about the portfolio, so hide balances masks all it says.
      // biome-ignore lint/suspicious/noArrayIndexKey: an answer's paragraphs never reorder
      <MessageBubble key={index} variant="soft">
        <MessageBubbleContent className="break-words">
          <Sensitive className="max-w-full">
            <Markdown text={bubble} />
          </Sensitive>
        </MessageBubbleContent>
      </MessageBubble>
    );
  });
}

/** The web pages the answer links to, listed by site behind one quiet toggle. */
function AnswerSources({ text }: { text: string }) {
  const sources = sourcesOf(text);
  if (sources.length === 0) return null;
  return (
    <Citations
      className="max-w-xl"
      citations={sources.map((source) => ({
        id: source.id,
        title: source.title,
        domain: source.site,
        url: source.url,
        // Its own icon: a favicon would have this browser call every site the answer cites.
        icon: <Globe2 className="size-3.5" />,
      }))}
    />
  );
}

/** The answer while it is being written: the same bubbles, and a held place for a chart on its way. */
function WritingAnswer({ text, label }: { text: string; label: string }) {
  const { text: written, drawing } = withoutOpenChart(text);
  return (
    <Message from="assistant" data-kind="writing" aria-label={label}>
      <MessageContent className="gap-1.5">
        <Answer text={written} />
        {drawing ? <Skeleton className="h-48 w-full max-w-xl rounded-3xl" /> : null}
      </MessageContent>
    </Message>
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The time for today's messages; the date as well for older ones. */
function useWhen(at: number): string {
  const format = useFormatter();
  const time = { hour: "numeric", minute: "2-digit" } as const;
  return Date.now() - at < DAY_MS && new Date(at).getDate() === new Date().getDate()
    ? format.dateTime(at, time)
    : format.dateTime(at, { ...time, month: "short", day: "numeric" });
}
