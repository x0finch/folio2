import { Cause, Duration, Effect } from "effect";
import { McpClient, McpProtocol, McpSchema } from "effect/ai";
import { GuardedHttpClient, isPrivateRefusal, withoutHttpTracing } from "./http";

// A remote MCP server the owner connected, over streamable HTTP. Its address is the owner's, so every
// request goes through the outbound guard; the bearer token rides in a header the HTTP spans would
// record, so they are off. Each use opens a session and closes it.

const TIMEOUT = Duration.seconds(15);
const MAX_MESSAGE_BYTES = 1_000_000;
/** Tools read from one server; more are left out. */
const MAX_MCP_TOOLS = 30;
const MAX_LIST_PAGES = 5;
const CLIENT = { name: "folio-assistant", version: "1" };

/** A tool as kept: what the model needs to call it, nothing the server says beyond that. */
export interface McpToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpTarget {
  readonly url: string;
  /** The opened token, only for the request that needs it. */
  readonly token: string | undefined;
}

/** Why talking to the server failed, in words that never carry its reply or the token. */
const problemOf = (error: unknown): string =>
  Cause.isTimeoutError(error)
    ? `the server did not answer within ${Duration.toSeconds(TIMEOUT)} seconds`
    : isPrivateRefusal(error)
      ? "that address is on a private network; only public servers can be reached"
      : "the server could not be reached or did not speak MCP";

const session = <A, E>(
  target: McpTarget,
  use: (client: McpClient.McpClient) => Effect.Effect<A, E>,
): Effect.Effect<A, string> =>
  Effect.gen(function* () {
    const client = yield* McpClient.make({
      ...CLIENT,
      timeout: TIMEOUT,
      discoveryLimits: { maxPages: MAX_LIST_PAGES, maxItems: MAX_MCP_TOOLS },
    }).pipe(
      Effect.provideServiceEffect(
        McpClient.Transport,
        McpClient.http({
          url: target.url,
          protocol: McpProtocol.v2025_06_18,
          headers:
            target.token === undefined ? undefined : { authorization: `Bearer ${target.token}` },
          maxMessageBytes: MAX_MESSAGE_BYTES,
        }),
      ),
    );
    return yield* use(client);
  }).pipe(
    Effect.scoped,
    Effect.timeout(TIMEOUT),
    Effect.mapError(problemOf),
    withoutHttpTracing,
    Effect.provide(GuardedHttpClient),
  );

const objectSchema = (schema: unknown): Record<string, unknown> =>
  typeof schema === "object" && schema !== null && !Array.isArray(schema)
    ? (schema as Record<string, unknown>)
    : { type: "object" };

/** The server's tools, at most `MAX_MCP_TOOLS`. */
export const listMcpTools = (
  target: McpTarget,
): Effect.Effect<ReadonlyArray<McpToolSpec>, string> =>
  session(target, (client) =>
    Effect.map(client.listTools(), (tools) =>
      tools.slice(0, MAX_MCP_TOOLS).map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: objectSchema(tool.inputSchema),
      })),
    ),
  );

export interface McpCallResult {
  readonly text: string;
  readonly isError: boolean;
}

const textOf = (result: McpSchema.CallToolResult): string => {
  const parts = result.content.flatMap((part) =>
    part.type === "text" ? [part.text] : [`[${part.type} left out]`],
  );
  if (parts.length > 0) return parts.join("\n");
  return result.structuredContent === undefined ? "" : JSON.stringify(result.structuredContent);
};

/** One call of one tool: its text, and whether the server said it failed. */
export const callMcpTool = (
  target: McpTarget,
  tool: McpToolSpec,
  args: Record<string, unknown>,
): Effect.Effect<McpCallResult, string> =>
  session(target, (client) =>
    Effect.map(
      client.callTool({
        tool: new McpSchema.Tool({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema as McpSchema.Tool["inputSchema"],
        }),
        arguments: args,
      }),
      (result) => ({ text: textOf(result), isError: result.isError === true }),
    ),
  );
