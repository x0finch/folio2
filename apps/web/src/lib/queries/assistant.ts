import { infiniteQueryOptions, type QueryClient, queryOptions } from "@tanstack/react-query";
import {
  getAssistantSettings,
  getAssistantStatus,
  getChannels,
  getConversation,
  getFile,
  getFiles,
  getMcpServers,
  getMemory,
  getModelKeys,
  getPins,
  getSeries,
  getSeriesPoints,
  getSkills,
  getSkillVersions,
  getTasks,
  listModels,
  setAssistantCurrency,
  setTimeZone,
} from "@/lib/server/assistant";
import { POLL_INTERVAL, STALE_TIME } from "./constants";
import { assistantKeys } from "./keys";
import { invalidateFor } from "./refresh";

const CONVERSATION_PAGE = 50;

export type AssistantStatus = Awaited<ReturnType<typeof getAssistantStatus>>;
export type ConversationPage = Awaited<ReturnType<typeof getConversation>>;
export type ConversationItem = ConversationPage["items"][number];
export type PendingApproval = ConversationPage["approvals"][number];
export type SettledApproval = NonNullable<
  Extract<ConversationItem, { kind: "message" }>["approval"]
>;
export type ProviderModels = Awaited<ReturnType<typeof listModels>>[number];
export type ModelKey = Awaited<ReturnType<typeof getModelKeys>>[number];
export type MemoryView = Awaited<ReturnType<typeof getMemory>>;
export type MemoryItem = MemoryView["memories"][number];
export type MemorySource = MemoryItem["source"];

export interface MemoryFilter {
  readonly query: string;
  readonly source: MemorySource | "all";
  readonly durability: "permanent" | "temporary" | "all";
}

/** What the assistant keeps, searched and filtered on the server. */
export const memoryQuery = (filter: MemoryFilter) =>
  queryOptions({
    queryKey: assistantKeys.memoryView(filter),
    queryFn: () =>
      getMemory({
        data: {
          query: filter.query.trim() || undefined,
          source: filter.source === "all" ? undefined : filter.source,
          durability: filter.durability === "all" ? undefined : filter.durability,
        },
      }),
    staleTime: STALE_TIME.assistant,
  });

export type SkillItem = Awaited<ReturnType<typeof getSkills>>[number];

export const skillsQuery = () =>
  queryOptions({
    queryKey: assistantKeys.skills(),
    queryFn: () => getSkills(),
    staleTime: STALE_TIME.assistant,
  });

export const skillVersionsQuery = (id: string) =>
  queryOptions({
    queryKey: assistantKeys.skillVersions(id),
    queryFn: () => getSkillVersions({ data: { id } }),
    staleTime: STALE_TIME.assistant,
  });

export type SeriesItem = Awaited<ReturnType<typeof getSeries>>[number];

export const seriesQuery = () =>
  queryOptions({
    queryKey: assistantKeys.series(),
    queryFn: () => getSeries(),
    staleTime: STALE_TIME.assistant,
  });

export const seriesPointsQuery = (name: string) =>
  queryOptions({
    queryKey: assistantKeys.seriesPoints(name),
    queryFn: () => getSeriesPoints({ data: { name } }),
    staleTime: STALE_TIME.assistant,
  });

export type FileItem = Awaited<ReturnType<typeof getFiles>>[number];

export const filesQuery = () =>
  queryOptions({
    queryKey: assistantKeys.files(),
    queryFn: () => getFiles(),
    staleTime: STALE_TIME.assistant,
  });

export const fileQuery = (path: string) =>
  queryOptions({
    queryKey: assistantKeys.file(path),
    queryFn: () => getFile({ data: { path } }),
    staleTime: STALE_TIME.assistant,
  });

export type TasksView = Awaited<ReturnType<typeof getTasks>>;
export type TaskItem = TasksView["tasks"][number];
export type TaskRun = TaskItem["history"][number];

/** Polled until `pollUntil` after a "run now", whose run ends after the write that queued it. */
export const tasksQuery = (pollUntil = 0) =>
  queryOptions({
    queryKey: assistantKeys.tasks(),
    queryFn: () => getTasks(),
    staleTime: STALE_TIME.assistant,
    refetchInterval: () => (Date.now() < pollUntil ? POLL_INTERVAL.assistant : false),
  });

export const assistantStatusQuery = () =>
  queryOptions({
    queryKey: assistantKeys.status(),
    queryFn: () => getAssistantStatus(),
    staleTime: STALE_TIME.assistant,
  });

export const assistantSettingsQuery = () =>
  queryOptions({
    queryKey: assistantKeys.settings(),
    queryFn: () => getAssistantSettings(),
    staleTime: STALE_TIME.settings,
  });

export type ChannelsView = Awaited<ReturnType<typeof getChannels>>;
export type ChannelItem = ChannelsView["channels"][number];

/** Every channel kind with its state; while one waits to be linked the page asks again often. */
export const channelsQuery = () =>
  queryOptions({
    queryKey: assistantKeys.channels(),
    queryFn: () => getChannels(),
    staleTime: STALE_TIME.settings,
  });

export type McpServerItem = Awaited<ReturnType<typeof getMcpServers>>[number];

export const mcpServersQuery = () =>
  queryOptions({
    queryKey: assistantKeys.mcpServers(),
    queryFn: () => getMcpServers(),
    staleTime: STALE_TIME.settings,
  });

export const modelKeysQuery = () =>
  queryOptions({
    queryKey: assistantKeys.modelKeys(),
    queryFn: () => getModelKeys(),
    staleTime: STALE_TIME.settings,
  });

// The server caches each key set's list; a refresh asks the providers again.
export const modelListQuery = () =>
  queryOptions({
    queryKey: assistantKeys.models(),
    queryFn: () => listModels({ data: {} }),
    staleTime: STALE_TIME.settings,
  });

export const refreshModelList = async (queryClient: QueryClient) =>
  queryClient.setQueryData(assistantKeys.models(), await listModels({ data: { refresh: true } }));

/** Whether the assistant still owes an answer: a letter it is on, one it has yet to take, or a reply on its way. */
export const conversationBusy = (page: ConversationPage | undefined): boolean =>
  page !== undefined && (page.running || page.waiting > 0 || page.delivering);

/**
 * Pages run newest first: the first holds the latest messages, each next one the messages before
 * it. With the event stream up (`live`) the events refetch it, and a slow poll only backs them up;
 * without it, polled fast while the assistant owes an answer, or until `pollUntil` after the owner
 * answered a request (that answer is not a letter, so `busy` cannot see it), and slowly otherwise.
 */
export const conversationQuery = (pollUntil = 0, live = false) =>
  infiniteQueryOptions({
    queryKey: assistantKeys.conversation(),
    queryFn: ({ pageParam }) =>
      getConversation({ data: { before: pageParam, limit: CONVERSATION_PAGE } }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) =>
      last.items.length < CONVERSATION_PAGE ? undefined : last.items[0]?.at,
    staleTime: STALE_TIME.assistant,
    refetchInterval: (query) =>
      (conversationBusy(query.state.data?.pages[0]) || Date.now() < pollUntil) && !live
        ? POLL_INTERVAL.assistant
        : POLL_INTERVAL.assistantSlow,
  });

export type PinView = Awaited<ReturnType<typeof getPins>>[number];

export const pinsQuery = () =>
  queryOptions({
    queryKey: assistantKeys.pins(),
    queryFn: () => getPins(),
    staleTime: STALE_TIME.assistant,
  });

export const browserTimeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
};

/**
 * The assistant keeps its own copy of the owner's zone and display currency, which only the
 * browser knows. Called by the writes that make the assistant usable or talk to it, so it is never
 * left on UTC/USD without anyone noticing, and by the currency switcher once the assistant is known.
 */
export async function syncAssistantSettings(
  queryClient: QueryClient,
  displayCurrency: string,
): Promise<void> {
  const settings = await queryClient.ensureQueryData(assistantSettingsQuery());
  const zone = browserTimeZone();
  const writes: Promise<unknown>[] = [];
  if (!settings.timeZoneSet && zone) writes.push(setTimeZone({ data: { timeZone: zone } }));
  if (settings.currency !== displayCurrency)
    writes.push(setAssistantCurrency({ data: { code: displayCurrency } }));
  if (writes.length === 0) return;
  // Best effort: a zone this server's runtime does not know must not stop the write it rides on.
  await Promise.allSettled(writes);
  await invalidateFor(queryClient, "assistant.settings");
}
