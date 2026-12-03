import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Provider } from "../src";

/** `input` is the whole prompt, cached parts included, whatever way the provider splits it. */
export interface FakeUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

interface FakeCall {
  readonly name: string;
  readonly input: unknown;
}

export type Reply =
  | {
      readonly text?: string;
      readonly calls?: ReadonlyArray<FakeCall>;
      readonly usage?: FakeUsage;
      /** Content the provider made itself (a search it ran), in its own wire format, before the rest. */
      readonly extra?: ReadonlyArray<Record<string, unknown>>;
    }
  | { readonly status: number; readonly body: unknown }
  | { readonly hang: true };

interface SeenTool {
  readonly name: string;
  readonly description?: string;
  readonly schema: unknown;
}

interface SeenToolResult {
  readonly id: string;
  readonly content: string;
  /** Only Anthropic's wire format flags a failed tool; the others carry it in the content. */
  readonly isError?: boolean;
}

/** One model call, read back from the provider's own wire format. */
export interface Seen {
  readonly headers: http.IncomingHttpHeaders;
  readonly path: string;
  readonly key: string | undefined;
  /** The request body exactly as sent. */
  readonly raw: Record<string, unknown>;
  readonly model: string;
  readonly maxTokens: number | undefined;
  readonly system: string;
  /** The first user message: the run's instruction. */
  readonly instruction: string;
  /** Every message of the conversation, serialized. */
  readonly transcript: string;
  readonly turns: number;
  readonly tools: ReadonlyArray<SeenTool>;
  readonly toolChoice: unknown;
  /** The tool results the model was shown since its last turn. */
  readonly toolResults: ReadonlyArray<SeenToolResult>;
  /** The client went away before the reply was written. */
  closedEarly: boolean;
}

export interface SeenGet {
  readonly headers: http.IncomingHttpHeaders;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly key: string | undefined;
}

interface Wire {
  /** What the provider's Effect AI client takes as `apiUrl`, after the origin. */
  readonly basePath: string;
  readonly callPath: string;
  readonly keyOf: (headers: http.IncomingHttpHeaders) => string | undefined;
  readonly read: (
    body: Record<string, unknown>,
  ) => Omit<Seen, "headers" | "path" | "key" | "raw" | "closedEarly">;
  readonly write: (
    reply: {
      text?: string;
      calls?: ReadonlyArray<FakeCall>;
      usage?: FakeUsage;
      extra?: ReadonlyArray<Json>;
    },
    model: string,
    index: number,
  ) => unknown;
  /** The body the provider sends with an error status. */
  readonly error: (status: number, code: string, message: string) => unknown;
}

type Json = Record<string, unknown>;

const DEFAULT_USAGE: FakeUsage = { input: 100, output: 10 };

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: Json) => (typeof block.text === "string" ? block.text : "")).join("");
};

const bearer = (headers: http.IncomingHttpHeaders): string | undefined =>
  headers.authorization?.replace(/^Bearer /, "");

const trailing = <A>(items: ReadonlyArray<A>, keep: (item: A) => boolean): ReadonlyArray<A> => {
  const kept: Array<A> = [];
  for (const item of items.toReversed()) {
    if (!keep(item)) break;
    kept.unshift(item);
  }
  return kept;
};

const anthropic: Wire = {
  basePath: "",
  callPath: "/v1/messages",
  keyOf: (headers) => headers["x-api-key"] as string | undefined,
  read: (body) => {
    const messages = body.messages as ReadonlyArray<Json>;
    const last = messages.at(-1)?.content;
    return {
      model: body.model as string,
      maxTokens: body.max_tokens as number | undefined,
      system: textOf(body.system),
      instruction: textOf(messages.find((message) => message.role === "user")?.content),
      transcript: JSON.stringify(messages),
      turns: messages.length,
      tools: ((body.tools ?? []) as ReadonlyArray<Json>).map((tool) => ({
        name: tool.name as string,
        description: tool.description as string,
        schema: tool.input_schema,
      })),
      toolChoice: body.tool_choice,
      toolResults: (Array.isArray(last) ? (last as ReadonlyArray<Json>) : [])
        .filter((block) => block.type === "tool_result")
        .map((block) => ({
          id: block.tool_use_id as string,
          content: textOf(block.content),
          isError: block.is_error === true,
        })),
    };
  },
  write: (reply, model, index) => {
    const usage = reply.usage ?? DEFAULT_USAGE;
    const calls = reply.calls ?? [];
    return {
      id: `msg_fake_${index}`,
      type: "message",
      role: "assistant",
      model,
      content: [
        ...(reply.extra ?? []),
        ...(reply.text === undefined ? [] : [{ type: "text", text: reply.text }]),
        ...calls.map((call, at) => ({
          type: "tool_use",
          id: `call_fake_${index}_${at}`,
          name: call.name,
          input: call.input,
        })),
      ],
      stop_reason: calls.length > 0 ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: usage.input - (usage.cacheRead ?? 0) - (usage.cacheWrite ?? 0),
        output_tokens: usage.output,
        ...(usage.cacheRead === undefined ? {} : { cache_read_input_tokens: usage.cacheRead }),
        ...(usage.cacheWrite === undefined
          ? {}
          : { cache_creation_input_tokens: usage.cacheWrite }),
      },
    };
  },
  error: (_status, code, message) => ({ type: "error", error: { type: code, message } }),
};

/** The Responses API, which is what `@effect/ai-openai` calls. */
const openai: Wire = {
  basePath: "/v1",
  callPath: "/v1/responses",
  keyOf: bearer,
  read: (body) => {
    const input = body.input as ReadonlyArray<Json>;
    const roleIs =
      (...roles: ReadonlyArray<string>) =>
      (item: Json) =>
        roles.includes(item.role as string);
    return {
      model: body.model as string,
      maxTokens: body.max_output_tokens as number | undefined,
      system: input
        .filter(roleIs("system", "developer"))
        .map((item) => textOf(item.content))
        .join(""),
      instruction: textOf(input.find(roleIs("user"))?.content),
      transcript: JSON.stringify(input),
      turns: input.length,
      tools: ((body.tools ?? []) as ReadonlyArray<Json>).map((tool) => ({
        name: tool.name as string,
        description: tool.description as string,
        schema: tool.parameters,
      })),
      toolChoice: body.tool_choice,
      toolResults: trailing(input, (item) => item.type === "function_call_output").map((item) => ({
        id: item.call_id as string,
        content: textOf(item.output),
      })),
    };
  },
  write: (reply, model, index) => {
    const usage = reply.usage ?? DEFAULT_USAGE;
    return {
      id: `resp_fake_${index}`,
      object: "response",
      model,
      created_at: 0,
      output: [
        ...(reply.extra ?? []),
        ...(reply.text === undefined
          ? []
          : [
              {
                id: `msg_fake_${index}`,
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: reply.text, annotations: [], logprobs: [] }],
              },
            ]),
        ...(reply.calls ?? []).map((call, at) => ({
          id: `fc_fake_${index}_${at}`,
          type: "function_call",
          call_id: `call_fake_${index}_${at}`,
          name: call.name,
          arguments: JSON.stringify(call.input),
          status: "completed",
        })),
      ],
      usage: {
        input_tokens: usage.input,
        output_tokens: usage.output,
        total_tokens: usage.input + usage.output,
        input_tokens_details: { cached_tokens: usage.cacheRead ?? 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    };
  },
  error: (_status, code, message) => ({
    error: { message, type: "invalid_request_error", param: null, code },
  }),
};

/** Chat Completions, which is what `@effect/ai-openrouter` calls. */
const openrouter: Wire = {
  basePath: "/api/v1",
  callPath: "/api/v1/chat/completions",
  keyOf: bearer,
  read: (body) => {
    const messages = body.messages as ReadonlyArray<Json>;
    return {
      model: body.model as string,
      maxTokens: body.max_tokens as number | undefined,
      system: messages
        .filter((message) => message.role === "system")
        .map((message) => textOf(message.content))
        .join(""),
      instruction: textOf(messages.find((message) => message.role === "user")?.content),
      transcript: JSON.stringify(messages),
      turns: messages.length,
      tools: ((body.tools ?? []) as ReadonlyArray<{ function: Json }>).map((tool) => ({
        name: tool.function.name as string,
        description: tool.function.description as string,
        schema: tool.function.parameters,
      })),
      toolChoice: body.tool_choice,
      toolResults: trailing(messages, (message) => message.role === "tool").map((message) => ({
        id: message.tool_call_id as string,
        content: textOf(message.content),
      })),
    };
  },
  write: (reply, model, index) => {
    const usage = reply.usage ?? DEFAULT_USAGE;
    const calls = reply.calls ?? [];
    return {
      id: `gen-fake-${index}`,
      system_fingerprint: null,
      object: "chat.completion",
      created: 0,
      model,
      choices: [
        {
          index: 0,
          finish_reason: calls.length > 0 ? "tool_calls" : "stop",
          message: {
            role: "assistant",
            content: reply.text ?? null,
            ...(calls.length === 0
              ? {}
              : {
                  tool_calls: calls.map((call, at) => ({
                    id: `call_fake_${index}_${at}`,
                    type: "function",
                    function: { name: call.name, arguments: JSON.stringify(call.input) },
                  })),
                }),
          },
        },
      ],
      usage: {
        prompt_tokens: usage.input,
        completion_tokens: usage.output,
        total_tokens: usage.input + usage.output,
        prompt_tokens_details: { cached_tokens: usage.cacheRead ?? 0 },
      },
    };
  },
  error: (status, _code, message) => ({ error: { code: status, message } }),
};

const WIRES: Record<Provider, Wire> = { anthropic, openai, openrouter };

export const says = (text: string, usage?: FakeUsage): Reply => ({
  text,
  ...(usage === undefined ? {} : { usage }),
});

export const calls = (name: string, input: unknown, usage?: FakeUsage): Reply => ({
  calls: [{ name, input }],
  ...(usage === undefined ? {} : { usage }),
});

export const finishes = (text: string, summary: string, usage?: FakeUsage): Reply =>
  calls("finish", { text, summary }, usage);

export const HANG: Reply = { hang: true };

/** An in-process provider API: scripted replies, every request recorded. */
export const startFake = async (provider: Provider) => {
  const wire = WIRES[provider];
  const requests: Array<Seen> = [];
  const gets: Array<SeenGet> = [];
  const queue: Array<Reply> = [];
  let respond: ((request: Seen) => Reply) | undefined;
  let serve: ((request: SeenGet) => Reply) | undefined;

  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    if (req.method === "GET") {
      const seen: SeenGet = {
        headers: req.headers,
        path: url.pathname,
        query: url.searchParams,
        key: wire.keyOf(req.headers),
      };
      gets.push(seen);
      const reply = serve?.(seen) ?? { status: 404, body: wire.error(404, "not_found", "no") };
      if ("status" in reply) send(res, reply.status, reply.body);
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    const request: Seen = {
      headers: req.headers,
      path: url.pathname,
      key: wire.keyOf(req.headers),
      raw: body,
      closedEarly: false,
      ...wire.read(body),
    };
    const index = requests.push(request);
    res.on("close", () => {
      if (!res.writableEnded) request.closedEarly = true;
    });
    if (url.pathname !== wire.callPath)
      return send(res, 404, wire.error(404, "not_found", "wrong path"));
    const reply =
      respond?.(request) ??
      queue.shift() ??
      ({ status: 500, body: wire.error(500, "api_error", "no reply left") } as const);
    if ("hang" in reply) return;
    if ("status" in reply) return send(res, reply.status, reply.body);
    send(res, 200, wire.write(reply, request.model, index));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  return {
    provider,
    origin,
    /** What goes into the brain's `baseUrls` for this provider. */
    baseUrl: `${origin}${wire.basePath}`,
    requests,
    gets,
    /** Replies for the next model calls, in order. */
    script: (...replies: ReadonlyArray<Reply>) => {
      queue.push(...replies);
    },
    /** Decides every reply from the request itself; for runs whose order is not known. */
    respondWith: (decide: (request: Seen) => Reply) => {
      respond = decide;
    },
    /** Answers every GET, the model list and the key check among them. */
    serve: (decide: (request: SeenGet) => Reply) => {
      serve = decide;
    },
    /** An error status with the body this provider would send. */
    fails: (status: number, code: string, message = "upstream says no"): Reply => ({
      status,
      body: wire.error(status, code, message),
    }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

export type Fake = Awaited<ReturnType<typeof startFake>>;
