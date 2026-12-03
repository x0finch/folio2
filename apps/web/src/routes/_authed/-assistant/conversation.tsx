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
  ThinkingShimmer,
  toast,
} from "@folio/ui";
import { Notebook } from "@folio/ui/icons";
import {
  type InfiniteData,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseInfiniteQuery,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { usePreferCurrency } from "@/lib/hooks/use-prefer-currency";
import {
  type AssistantStatus,
  assistantStatusQuery,
  type ConversationItem,
  type ConversationPage,
  conversationBusy,
  conversationQuery,
  modelListQuery,
  syncAssistantSettings,
} from "@/lib/queries/assistant";
import { POLL_INTERVAL } from "@/lib/queries/constants";
import { assistantKeys } from "@/lib/queries/keys";
import { invalidateFor } from "@/lib/queries/refresh";
import { answerApproval, sendMessage } from "@/lib/server/assistant";
import { ApprovalCard, SettledApprovalCard } from "./approval-card";
import { Composer } from "./composer";
import { threadOf, undelivered, withoutAnnouncedApprovals } from "./conversation-view";
import { MemorySheet } from "./memory-sheet";
import { useModelPick } from "./model-pick";
import { StatusLine } from "./status-line";

const authedApi = getRouteApi("/_authed");

/** How close to the top of the thread scrolling has to come before earlier messages load. */
const LOAD_EARLIER_PX = 160;
/** An answered request runs a moment later, outside any letter; the thread is watched this long. */
const AFTER_ANSWER_POLL_MS = 30_000;

type Thread = InfiniteData<ConversationPage, number | undefined>;

export function Conversation({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Assistant");
  const queryClient = useQueryClient();
  const { user } = authedApi.useRouteContext();
  const { currency } = usePreferCurrency();
  const [pollUntil, setPollUntil] = useState(0);
  // Held in the page, which stays alive across tabs: private mode lasts until the owner turns it off.
  const [isPrivate, setPrivate] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const thread = useSuspenseInfiniteQuery(conversationQuery(pollUntil));
  const latest = thread.data.pages[0];
  const busy = conversationBusy(latest);
  // Same key as the page's own read; polling here keeps the status line current while it works.
  useQuery({ ...assistantStatusQuery(), refetchInterval: busy ? POLL_INTERVAL.assistant : false });
  const models = useQuery(modelListQuery());
  const listed = models.data
    ? new Set(models.data.flatMap((group) => group.models.map((model) => model.ref)))
    : undefined;
  const { pick, setPick } = useModelPick(user.id, listed);
  const items = withoutAnnouncedApprovals(
    threadOf(thread.data.pages),
    latest?.approvals.map((approval) => approval.id) ?? [],
  );

  // Between tries nothing is thinking: the letter itself says why it waits and until when.
  const backingOff =
    latest?.running === false &&
    items.some((item) => item.kind === "letter" && item.failure?.retryAt != null);

  const send = useMutation({
    mutationFn: async (vars: { text: string; model: string | undefined; private: boolean }) => {
      await syncAssistantSettings(queryClient, currency.code);
      return sendMessage({ data: vars });
    },
    onMutate: async ({ text, model, private: isPrivateLetter }) => {
      const key = assistantKeys.conversation();
      await queryClient.cancelQueries({ queryKey: key });
      const before = queryClient.getQueryData<Thread>(key);
      queryClient.setQueryData<Thread>(key, (data) => {
        const [first, ...rest] = data?.pages ?? [];
        if (!data || !first) return data;
        const letter: ConversationItem = {
          kind: "letter",
          id: `sending:${crypto.randomUUID()}`,
          at: Date.now(),
          text,
          status: "pending",
          model: model ?? null,
          failure: null,
          private: isPrivateLetter,
          // The server's copy replaces this on refetch, secrets cut out.
          secretsRemoved: 0,
        };
        return {
          ...data,
          pages: [
            { ...first, items: [...first.items, letter], waiting: first.waiting + 1 },
            ...rest,
          ],
        };
      });
      return { before };
    },
    onError: (_error, _vars, context) => {
      queryClient.setQueryData(assistantKeys.conversation(), context?.before);
      toast.error(t("sendFailed"));
    },
    onSettled: () => invalidateFor(queryClient, "assistant.conversation"),
  });

  const answer = useMutation({
    mutationFn: (vars: { id: string; decision: "approve" | "deny" }) =>
      answerApproval({ data: vars }),
    onSuccess: () => setPollUntil(Date.now() + AFTER_ANSWER_POLL_MS),
    onError: () => toast.error(t("answerFailed")),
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

  return (
    <div className="flex h-[calc(100svh-15rem)] flex-col gap-4 lg:h-[calc(100svh-7rem)]">
      <div className="flex justify-end">
        <Button size="sm" variant="ghost" onClick={() => setMemoryOpen(true)}>
          <Notebook />
          {t("memory")}
        </Button>
      </div>
      <MemorySheet open={memoryOpen} onOpenChange={setMemoryOpen} />
      <MessageScroller
        className="min-h-0 flex-1"
        viewportRef={viewportRef}
        viewportProps={{ onScroll }}
        busy={busy}
        label={t("assistant")}
        contentClassName="flex min-h-full flex-col justify-end gap-6 py-4"
      >
        {thread.isFetchingNextPage ? (
          <p className="text-center text-muted-foreground text-xs">{t("loadingEarlier")}</p>
        ) : null}
        {items.length === 0 && !busy ? (
          <p className="text-center text-muted-foreground text-sm">{t("noMessages")}</p>
        ) : null}
        <MessageGroup spacing="default" className="gap-6">
          {items.map((item) => (
            <ThreadItem key={item.id} item={item} />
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
          ) : busy && !backingOff ? (
            <Message from="assistant">
              <MessageContent>
                <ThinkingShimmer className="text-muted-foreground text-sm">
                  {t("thinking")}
                </ThinkingShimmer>
              </MessageContent>
            </Message>
          ) : null}
        </MessageGroup>
      </MessageScroller>
      <StatusLine status={status} />
      <Composer
        groups={models.data ?? []}
        pick={pick}
        defaultModel={status.defaultModel}
        onPick={setPick}
        onSend={(text) => send.mutate({ text, model: pick, private: isPrivate })}
        isPrivate={isPrivate}
        onPrivateChange={setPrivate}
      />
    </div>
  );
}

export function ThreadItem({ item }: { item: ConversationItem }) {
  const t = useTranslations("Assistant");
  const when = useWhen(item.at);
  const format = useFormatter();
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
          <span>{own ? t("you") : t("assistant")}</span>
          <time dateTime={new Date(item.at).toISOString()}>{when}</time>
          {unprompted ? <span data-unprompted>· {t("unprompted")}</span> : null}
          {item.private ? <span data-private>· {t("privateMark")}</span> : null}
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
