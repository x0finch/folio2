// The bench's network. The assistant's model provider is the bench driver: the production brain
// sends its Anthropic Messages request here, and the request waits until the driver answers it.
// Everything else is refused unless its host was allowed, except a canned price source.

/** Where the bench points ANTHROPIC_BASE_URL; `.invalid` never resolves, so nothing leaks out. */
export const BENCH_MODEL_ORIGIN = "http://model.bench.invalid";
const BENCH_MODEL = "bench-model";
export const BENCH_MODEL_REF = `anthropic:${BENCH_MODEL}`;

const COINGECKO_HOST = "api.coingecko.com";
const SIMPLE_PRICE_PATH = "/api/v3/simple/price";
/** A rough tokens-per-character ratio, so a run's budget moves as it would with a real model. */
const CHARS_PER_TOKEN = 4;
const MS_PER_SECOND = 1_000;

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
    readonly description?: string;
    readonly input_schema?: unknown;
  }>;
  readonly tool_choice?: unknown;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  readonly [key: string]: unknown;
}

export interface CannedPrice {
  readonly usd: number;
  readonly change24hPct: number;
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
  /** The model call waiting on the driver, if any. */
  readonly pending: () => ModelRequest | undefined;
  /** Resolves when a model call starts waiting (at once if one already is). */
  readonly nextCall: () => Promise<ModelRequest>;
  /** Hands the driver's reply to the waiting call; returns the tool-use ids given to its calls. */
  readonly answer: (reply: DriverReply) => ReadonlyArray<string>;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

/** The reply in the shape Anthropic answers a Messages request with. */
const anthropicMessage = (
  reply: DriverReply,
  request: ModelRequest,
  ids: ReadonlyArray<string>,
) => {
  const calls = reply.calls ?? [];
  const content = [
    ...(reply.text ? [{ type: "text", text: reply.text }] : []),
    ...calls.map((call, index) => ({
      type: "tool_use",
      id: ids[index],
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
    stop_reason: calls.length > 0 ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: estimateTokens(JSON.stringify(request)),
      output_tokens: estimateTokens(JSON.stringify(content)),
    },
  };
};

export const makeModelGate = (options: {
  readonly passthrough: typeof globalThis.fetch;
  readonly allowHosts: ReadonlyArray<string>;
  readonly prices: Readonly<Record<string, CannedPrice>>;
  /** Pages by exact URL, answered before any host is allowed through. */
  readonly pages: ReadonlyMap<string, CannedPage>;
  readonly now: () => number;
}): ModelGate => {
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

  const simplePrice = (url: URL) => {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter((id) => id !== "");
    const at = Math.floor(options.now() / MS_PER_SECOND);
    return json(
      Object.fromEntries(
        ids.flatMap((id) => {
          const price = options.prices[id];
          return price === undefined
            ? []
            : [[id, { usd: price.usd, usd_24h_change: price.change24hPct, last_updated_at: at }]];
        }),
      ),
    );
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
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
    if (url.hostname === COINGECKO_HOST && url.pathname === SIMPLE_PRICE_PATH)
      return simplePrice(url);
    throw new TypeError(`bench: outbound request to ${url.hostname} refused (allow it at start)`);
  };

  return {
    fetch,
    pending: () => waiting?.request,
    nextCall: () =>
      waiting === undefined
        ? new Promise((resolve) => listeners.push(resolve))
        : Promise.resolve(waiting.request),
    answer: (reply) => {
      const current = waiting;
      if (current === undefined) throw new Error("no model call is waiting for an answer");
      waiting = undefined;
      const ids = (reply.calls ?? []).map(() => `toolu_bench_${++callCount}`);
      current.answer(json(anthropicMessage(reply, current.request, ids)));
      return ids;
    },
  };
};
