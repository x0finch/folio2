// The bench's network. The assistant's model provider is the bench driver: the production brain
// sends its Anthropic Messages request here, and the request waits until the driver answers it.
// Everything else is refused unless its host was allowed, except the canned upstreams.

/** Where the bench points ANTHROPIC_BASE_URL; `.invalid` never resolves, so nothing leaks out. */
export const BENCH_MODEL_ORIGIN = "http://model.bench.invalid";
const BENCH_MODEL = "bench-model";
export const BENCH_MODEL_REF = `anthropic:${BENCH_MODEL}`;

/** A rough tokens-per-character ratio, so a run's budget moves as it would with a real model. */
const CHARS_PER_TOKEN = 4;

export interface ToolCall {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

/** What the driver answers for one model call. */
export interface DriverReply {
  readonly text?: string | undefined;
  readonly calls?: ReadonlyArray<ToolCall> | undefined;
}

/** The request as the production brain sent it: Anthropic's Messages API body, untouched. */
export interface ModelRequest {
  readonly model?: string;
  readonly system?: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly tools?: ReadonlyArray<{
    readonly name: string;
    /** Set on a tool the provider runs itself, e.g. `web_search_20250305`. */
    readonly type?: string;
    readonly description?: string;
    readonly input_schema?: unknown;
  }>;
  readonly tool_choice?: unknown;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  readonly [key: string]: unknown;
}

/** One result of the canned web search the bench plays for the provider. */
export interface CannedSearchResult {
  readonly url: string;
  readonly title: string;
}

export interface CannedPage {
  readonly body: string;
  readonly contentType: string;
}

interface Waiting {
  readonly request: ModelRequest;
  readonly answer: (response: Response) => void;
}

export interface ModelGate {
  readonly fetch: typeof globalThis.fetch;
  /** Requests not yet answered, the waiting model call included. */
  readonly inFlight: () => number;
  /** The model call waiting on the driver, if any. */
  readonly pending: () => ModelRequest | undefined;
  /** Resolves when a model call starts waiting (at once if one already is). */
  readonly nextCall: () => Promise<ModelRequest>;
  /** Hands the driver's reply to the waiting call; returns the tool-use ids given to its calls. */
  readonly answer: (reply: DriverReply) => ReadonlyArray<string>;
  /** What the provider's own search found for a call, by its id; undefined for any other call. */
  readonly searched: (id: string) => ReadonlyArray<CannedSearchResult> | undefined;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

/** Whether the request offers `name` as one of Anthropic's own tools, run on its side. */
const isServerTool = (request: ModelRequest, name: string): boolean =>
  (request.tools ?? []).some(
    (tool) =>
      tool.name === name && typeof tool.type === "string" && tool.type.startsWith("web_search"),
  );

/**
 * The reply in the shape Anthropic answers a Messages request with. A call of Anthropic's own web
 * search is run here, as Anthropic runs it within the same answer: its call and its results come
 * first, and the reply goes on after them.
 */
const anthropicMessage = (
  reply: DriverReply,
  request: ModelRequest,
  ids: ReadonlyArray<string>,
  search: (id: string) => ReadonlyArray<CannedSearchResult>,
) => {
  const calls = (reply.calls ?? []).map((call, index) => ({ call, id: ids[index] ?? "" }));
  const served = calls.filter(({ call }) => isServerTool(request, call.name));
  const client = calls.filter(({ call }) => !isServerTool(request, call.name));
  const content = [
    ...served.flatMap(({ call, id }) => [
      { type: "server_tool_use", id, name: call.name, input: call.input },
      {
        type: "web_search_tool_result",
        tool_use_id: id,
        content: search(id).map((result) => ({
          type: "web_search_result",
          url: result.url,
          title: result.title,
          encrypted_content: "bench",
          page_age: null,
        })),
      },
    ]),
    ...(reply.text ? [{ type: "text", text: reply.text }] : []),
    ...client.map(({ call, id }) => ({
      type: "tool_use",
      id,
      name: call.name,
      input: call.input,
    })),
  ];
  return {
    id: `msg_bench_${ids[0] ?? "text"}`,
    type: "message",
    role: "assistant",
    model: request.model ?? BENCH_MODEL,
    content,
    stop_reason: client.length > 0 ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: estimateTokens(JSON.stringify(request)),
      output_tokens: estimateTokens(JSON.stringify(content)),
    },
  };
};

type AnthropicMessage = ReturnType<typeof anthropicMessage>;

/** The same message as Anthropic streams it, which is how the brain asks for it. */
const anthropicStream = (message: AnthropicMessage): Response => {
  const blocks = message.content.flatMap((block, index) => {
    const start = (opened: unknown) => ({
      type: "content_block_start",
      index,
      content_block: opened,
    });
    const delta = (change: unknown) => ({ type: "content_block_delta", index, delta: change });
    const stop = { type: "content_block_stop", index };
    if ("text" in block)
      return [start({ ...block, text: "" }), delta({ type: "text_delta", text: block.text }), stop];
    if (!("input" in block)) return [start(block), stop];
    return [
      start({ ...block, input: {} }),
      delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input) }),
      stop,
    ];
  });
  const events = [
    {
      type: "message_start",
      message: {
        ...message,
        content: [],
        stop_reason: null,
        usage: { ...message.usage, output_tokens: 1 },
      },
    },
    ...blocks,
    {
      type: "message_delta",
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: message.usage.output_tokens },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
};

export const makeModelGate = (options: {
  readonly passthrough: typeof globalThis.fetch;
  readonly allowHosts: ReadonlyArray<string>;
  /** Pages by exact URL, answered before any host is allowed through. */
  readonly pages: ReadonlyMap<string, CannedPage>;
  /** The canned answer for a host the bench plays itself (exchanges, chains, the price source, channels). */
  readonly upstream: (url: URL, request: Request) => Promise<Response | undefined>;
  /** What the provider's own web search finds for a query. */
  readonly search: (query: string) => ReadonlyArray<CannedSearchResult>;
}): ModelGate => {
  const searches = new Map<string, ReadonlyArray<CannedSearchResult>>();
  let waiting: Waiting | undefined;
  let listeners: Array<(request: ModelRequest) => void> = [];
  let callCount = 0;

  const models = () =>
    json({
      data: [
        {
          type: "model",
          id: BENCH_MODEL,
          display_name: "Bench driver",
          created_at: "2026-01-01T00:00:00Z",
        },
      ],
      has_more: false,
      first_id: BENCH_MODEL,
      last_id: BENCH_MODEL,
    });

  const message = (request: Request) =>
    new Promise<Response>((resolve, reject) => {
      void request.text().then((raw) => {
        const body = JSON.parse(raw) as ModelRequest;
        waiting = { request: body, answer: resolve };
        request.signal.addEventListener("abort", () => {
          waiting = undefined;
          reject(request.signal.reason);
        });
        const notify = listeners;
        listeners = [];
        for (const listener of notify) listener(body);
      }, reject);
    });

  let inFlight = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    inFlight++;
    try {
      return await route(input, init);
    } finally {
      inFlight--;
    }
  };

  const route: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === BENCH_MODEL_ORIGIN) {
      if (request.method === "GET" && url.pathname === "/v1/models") return models();
      if (request.method === "POST" && url.pathname === "/v1/messages") return message(request);
      return json(
        { type: "error", error: { type: "not_found_error", message: url.pathname } },
        404,
      );
    }
    const page = options.pages.get(url.href);
    if (page !== undefined)
      return new Response(page.body, { headers: { "content-type": page.contentType } });
    if (options.allowHosts.includes(url.hostname)) return options.passthrough(input, init);
    const canned = await options.upstream(url, request);
    if (canned !== undefined) return canned;
    throw new TypeError(`bench: outbound request to ${url.hostname} refused (allow it at start)`);
  };

  return {
    fetch,
    inFlight: () => inFlight,
    pending: () => waiting?.request,
    nextCall: () =>
      waiting === undefined
        ? new Promise((resolve) => listeners.push(resolve))
        : Promise.resolve(waiting.request),
    answer: (reply) => {
      const current = waiting;
      if (current === undefined) throw new Error("no model call is waiting for an answer");
      waiting = undefined;
      const ids = (reply.calls ?? []).map((call) =>
        isServerTool(current.request, call.name)
          ? `srvtoolu_bench_${++callCount}`
          : `toolu_bench_${++callCount}`,
      );
      for (const [index, call] of (reply.calls ?? []).entries()) {
        const id = ids[index];
        if (id?.startsWith("srvtoolu_"))
          searches.set(id, options.search(String(call.input.query ?? "")));
      }
      const searched = (id: string) => searches.get(id) ?? [];
      const message = anthropicMessage(reply, current.request, ids, searched);
      current.answer(current.request.stream === true ? anthropicStream(message) : json(message));
      return ids;
    },
    searched: (id) => searches.get(id),
  };
};
