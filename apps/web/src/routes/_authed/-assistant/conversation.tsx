import {
  Button,
  Message,
  MessageBubble,
  MessageBubbleContent,
  MessageContent,
  MessageFooter,
  MessageGroup,
  MessageHeader,
  MessageMarker,
  MessageScroller,
  Switch,
  ThinkingShimmer,
  toast,
} from "@folio/ui";
import { Notebook } from "@folio/ui/icons";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseInfiniteQuery,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { storedPreference } from "@/lib/hooks/stored-preference";
import { useAssistantLive } from "@/lib/hooks/use-assistant-live";
import { usePreferCurrency } from "@/lib/hooks/use-prefer-currency";
import {
  type AssistantStatus,
  assistantStatusQuery,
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
import { answerApproval, sendMessage, stopAssistant } from "@/lib/server/assistant";
import { ApprovalCard, SettledApprovalCard } from "./approval-card";
import { Composer } from "./composer";
import { threadOf, undelivered, withoutAnnouncedApprovals } from "./conversation-view";
import { MemorySheet } from "./memory-sheet";
import { useModelPick } from "./model-pick";
import { LiveRunLine, RunLine } from "./run-line";
import { StatusLine } from "./status-line";

const authedApi = getRouteApi("/_authed");

/** How close to the top of the thread scrolling has to come before earlier messages load. */
const LOAD_EARLIER_PX = 160;
/** An answered request runs a moment later, outside any letter; the thread is watched this long. */
const AFTER_ANSWER_POLL_MS = 30_000;

/** Per browser: whether the thread shows what each run did, or only what was said. */
const activityShown = storedPreference(
  "folio_assistant_activity",
  (raw) => (raw === "hidden" ? "hidden" : "shown"),
  "shown",
);

interface Letter {
  readonly text: string;
  readonly model: string | undefined;
  readonly private: boolean;
}

export function Conversation({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Assistant");
  const tb = useTranslations("Bot");
  const queryClient = useQueryClient();
  const { user } = authedApi.useRouteContext();
  const { currency } = usePreferCurrency();
  const [pollUntil, setPollUntil] = useState(0);
  // Held in the page, which stays alive across tabs: private mode lasts until the owner turns it off.
  const [isPrivate, setPrivate] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [store] = useState<ThreadStore>(createThreadStore);
  const local = useThreadState(store);
  const showActivity = activityShown.useValue() === "shown";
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
  const items = showActivity ? all : all.filter((item) => item.kind !== "run");
  const outgoing = pendingLetters(local, new Set(all.map((item) => item.id)));
  // A letter on its way is owed an answer as much as one the server lists.
  const sending = outgoing.some((letter) => letter.status !== "failed");
  const liveRun = live.connected ? local.run : null;
  const working = liveRun !== null || latest?.working === true;
  const name = status.name ?? t("assistant");

  // Between tries nothing is thinking: the letter itself says why it waits and until when.
  const backingOff =
    latest?.running === false &&
    items.some((item) => item.kind === "letter" && item.failure?.retryAt != null);

  const send = useMutation({
    mutationFn: async ({ letter }: { id: string; letter: Letter }) => {
      await syncAssistantSettings(queryClient, currency.code);
      return sendMessage({ data: letter });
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

  function retry(letter: OutgoingLetter) {
    store.dispatch({ type: "retry", id: letter.id });
    send.mutate({
      id: letter.id,
      letter: { text: letter.text, model: letter.model, private: letter.private },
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
      {/* The page title already carries its name. */}
      <div className="flex items-center justify-end gap-3">
        <div className="flex shrink-0 items-center gap-2">
          <Switch
            checked={showActivity}
            onCheckedChange={(next) => activityShown.write(next ? "shown" : "hidden")}
            label={tb("run.showActivity")}
            className="text-muted-foreground text-xs"
          />
          <Button size="sm" variant="ghost" onClick={() => setMemoryOpen(true)}>
            <Notebook />
            {t("memory")}
          </Button>
        </div>
      </div>
      <MemorySheet open={memoryOpen} onOpenChange={setMemoryOpen} />
      <MessageScroller
        className="min-h-0 flex-1"
        viewportRef={viewportRef}
        viewportProps={{ onScroll }}
        busy={busy || liveRun !== null}
        label={name}
        contentClassName="flex min-h-full flex-col justify-end gap-6 py-4"
      >
        {thread.isFetchingNextPage ? (
          <p className="text-center text-muted-foreground text-xs">{t("loadingEarlier")}</p>
        ) : null}
        {items.length === 0 && outgoing.length === 0 && !busy ? (
          <p className="text-center text-muted-foreground text-sm">{t("noMessages")}</p>
        ) : null}
        <MessageGroup spacing="default" className="gap-6">
          {items.map((item) => (
            <ThreadItem key={item.id} item={item} name={name} working={working} />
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
          {latest?.approvals.map((approval) => (
            <ApprovalCard
              key={approval.id}
              approval={approval}
              pending={answer.isPending && answer.variables?.id === approval.id}
              onAnswer={(decision) => answer.mutate({ id: approval.id, decision })}
            />
          ))}
          {busy && !backingOff && status.state === "paused" ? (
            <p className="text-center text-muted-foreground text-sm" data-slot="held-while-paused">
              {t("answersWhenResumed")}
            </p>
          ) : liveRun || working || sending || (busy && !backingOff) ? (
            <div className="flex items-start justify-between gap-3">
              {liveRun && showActivity ? (
                <LiveRunLine run={liveRun} />
              ) : (
                <Thinking label={t("thinking")} />
              )}
              {stopButton}
            </div>
          ) : null}
        </MessageGroup>
      </MessageScroller>
      <StatusLine status={status} />
      <Composer
        groups={models.data ?? []}
        pick={pick}
        defaultModel={status.defaultModel}
        onPick={setPick}
        onSend={(text) => write({ text, model: pick, private: isPrivate })}
        isPrivate={isPrivate}
        onPrivateChange={setPrivate}
      />
    </div>
  );
}

function Thinking({ label }: { label: string }) {
  return (
    <Message from="assistant">
      <MessageContent>
        <ThinkingShimmer className="text-muted-foreground text-sm">{label}</ThinkingShimmer>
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
  return (
    <Message from="user" data-kind="letter" data-outgoing={letter.status}>
      <MessageContent>
        <MessageHeader className="text-xs">
          <span>{t("you")}</span>
          {letter.private ? <span data-private>· {t("privateMark")}</span> : null}
        </MessageHeader>
        <MessageBubble variant="soft">
          <MessageBubbleContent className="whitespace-pre-wrap break-words">
            {letter.text}
          </MessageBubbleContent>
        </MessageBubble>
        <MessageFooter className="flex-wrap items-center gap-2 text-xs">
          {letter.status === "failed" && letter.failure ? (
            <>
              <span data-failure={letter.failure}>{tb(`letter.failed.${letter.failure}`)}</span>
              <Button size="sm" variant="outline" onClick={onRetry}>
                {tb("letter.retry")}
              </Button>
              <Button size="sm" variant="ghost" onClick={onDiscard}>
                {tb("letter.discard")}
              </Button>
            </>
          ) : working ? (
            <span data-queued>{tb("letter.queued")}</span>
          ) : (
            <span>{tb("letter.sending")}</span>
          )}
        </MessageFooter>
      </MessageContent>
    </Message>
  );
}

export function ThreadItem({
  item,
  name,
  working = false,
}: {
  item: ConversationItem;
  /** What the owner calls the assistant; the generic word until they name it. */
  name?: string;
  /** A run is going on: a letter no run has taken waits behind it. */
  working?: boolean;
}) {
  const t = useTranslations("Assistant");
  const tb = useTranslations("Bot");
  const when = useWhen(item.at);
  const format = useFormatter();
  if (item.kind === "run") return <RunLine run={item} />;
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
  const unprompted = item.kind === "message" && !item.reply;
  return (
    <Message from={own ? "user" : "assistant"} data-kind={own ? "letter" : "message"}>
      <MessageContent>
        <MessageHeader className="text-xs">
          <span>{own ? t("you") : (name ?? t("assistant"))}</span>
          <time dateTime={new Date(item.at).toISOString()}>{when}</time>
          {unprompted ? <span data-unprompted>· {t("unprompted")}</span> : null}
          {item.private ? <span data-private>· {t("privateMark")}</span> : null}
          {item.channel ? (
            <span data-channel={item.channel}>· {t("viaChannel", { channel: item.channel })}</span>
          ) : null}
        </MessageHeader>
        <MessageBubble variant={own ? "soft" : "ghost"}>
          <MessageBubbleContent className="whitespace-pre-wrap break-words">
            {/* The assistant talks about the portfolio, so hide balances masks all it says; the
                owner's own words stay readable. */}
            {own ? item.text : <Sensitive className="max-w-full">{item.text}</Sensitive>}
          </MessageBubbleContent>
        </MessageBubble>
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
        ) : item.kind === "letter" && item.status === "pending" && !item.claimed && working ? (
          <MessageFooter className="text-xs" data-queued>
            {tb("letter.queued")}
          </MessageFooter>
        ) : null}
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
