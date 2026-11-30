import http from "node:http";
import type { AddressInfo } from "node:net";

interface Block {
  readonly type: string;
  readonly [key: string]: unknown;
}

interface FakeUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
}

export type Reply =
  | { readonly content: ReadonlyArray<Block>; readonly usage?: FakeUsage }
  | { readonly status: number; readonly errorType: string; readonly message: string }
  | { readonly hang: true };

export interface FakeMessage {
  readonly role: string;
  readonly content: string | ReadonlyArray<Block>;
}

export interface FakeRequest {
  readonly headers: http.IncomingHttpHeaders;
  readonly body: {
    readonly model: string;
    readonly max_tokens: number;
    readonly system?: string | ReadonlyArray<{ readonly text: string }>;
    readonly messages: ReadonlyArray<FakeMessage>;
    readonly tools?: ReadonlyArray<{
      readonly name: string;
      readonly description?: string;
      readonly input_schema: unknown;
    }>;
    readonly tool_choice?: { readonly type: string; readonly name?: string };
  };
  /** The client went away before the reply was written. */
  closedEarly: boolean;
}

const DEFAULT_USAGE: FakeUsage = { input_tokens: 100, output_tokens: 10 };

export const says = (text: string, usage?: FakeUsage): Reply => ({
  content: [{ type: "text", text }],
  ...(usage === undefined ? {} : { usage }),
});

export const calls = (name: string, input: unknown, usage?: FakeUsage): Reply => ({
  content: [{ type: "tool_use", name, input }],
  ...(usage === undefined ? {} : { usage }),
});

export const finishes = (text: string, summary: string, usage?: FakeUsage): Reply =>
  calls("finish", { text, summary }, usage);

export const fails = (status: number, errorType: string, message = "upstream says no"): Reply => ({
  status,
  errorType,
  message,
});

export const HANG: Reply = { hang: true };

export const systemOf = (request: FakeRequest): string => {
  const system = request.body.system;
  if (system === undefined) return "";
  return typeof system === "string" ? system : system.map((block) => block.text).join("");
};

export const blocksOf = (message: FakeMessage | undefined): ReadonlyArray<Block> => {
  if (message === undefined) return [];
  return typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : message.content;
};

/** The tool results the model was shown in a request's last message. */
export const toolResultsOf = (request: FakeRequest | undefined): ReadonlyArray<Block> =>
  blocksOf(request?.body.messages.at(-1)).filter((block) => block.type === "tool_result");

/** An in-process Anthropic Messages API: scripted replies, every request recorded. */
export const startFakeAnthropic = async () => {
  const requests: Array<FakeRequest> = [];
  const queue: Array<Reply> = [];
  let respond: ((request: FakeRequest) => Reply) | undefined;

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request: FakeRequest = {
      headers: req.headers,
      body: JSON.parse(raw),
      closedEarly: false,
    };
    const index = requests.push(request);
    res.on("close", () => {
      if (!res.writableEnded) request.closedEarly = true;
    });
    const reply = respond?.(request) ?? queue.shift() ?? fails(500, "api_error", "no reply left");
    if ("hang" in reply) return;
    if ("status" in reply) {
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: { type: reply.errorType, message: reply.message },
          request_id: `req_fake_${index}`,
        }),
      );
      return;
    }
    const content = reply.content.map((block, at) =>
      block.type === "tool_use" ? { id: `toolu_fake_${index}_${at}`, ...block } : block,
    );
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: `msg_fake_${index}`,
        type: "message",
        role: "assistant",
        model: request.body.model,
        content,
        stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: reply.usage ?? DEFAULT_USAGE,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    /** Replies for the next requests, in order. */
    script: (...replies: ReadonlyArray<Reply>) => {
      queue.push(...replies);
    },
    /** Decides every reply from the request itself; for runs whose order is not known. */
    respondWith: (decide: (request: FakeRequest) => Reply) => {
      respond = decide;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

export type FakeAnthropic = Awaited<ReturnType<typeof startFakeAnthropic>>;
