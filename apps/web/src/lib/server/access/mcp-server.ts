import { Effect } from "effect";
import { z } from "zod";
import { FOLIO_READ_TOOLS, runFolioTool } from "@/lib/server/assistant/folio-tools";

// Folio as an MCP server over streamable HTTP, for AI apps the owner connects. Stateless: every
// request stands alone and gets one JSON answer, so there is no session and nothing to stream. It
// serves the read tools only; nothing here changes what the owner holds.

const LATEST_PROTOCOL = "2025-06-18";
const PROTOCOLS = [LATEST_PROTOCOL, "2025-03-26", "2024-11-05"];
const SERVER = { name: "folio", version: "1" };
const INSTRUCTIONS =
  "Read-only access to one person's crypto portfolio in Folio: net worth, holdings, history and prices. Figures are stored in USD and also given in their display currency.";

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INVALID_REQUEST = -32600;

const Message = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const CallParams = z.object({ name: z.string(), arguments: z.unknown().optional() });

/** What goes back: a JSON-RPC answer, or nothing for a notification. */
export type McpAnswer = { readonly jsonrpc: "2.0"; readonly id: string | number | null } & (
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string } }
);

const callTool = (userId: string, params: unknown) => {
  const call = CallParams.safeParse(params);
  const tool = call.success
    ? FOLIO_READ_TOOLS.find((one) => one.name === call.data.name)
    : undefined;
  if (!call.success || tool === undefined) return Effect.succeed(undefined);
  return runFolioTool(tool, userId, call.data.arguments).pipe(
    Effect.map((output) => ({ content: [{ type: "text", text: JSON.stringify(output) }] })),
    // A tool that refuses is an answer the caller reads, not a protocol error.
    Effect.catch((refused) =>
      Effect.succeed({ content: [{ type: "text", text: refused.reason }], isError: true }),
    ),
  );
};

/** Answers one message as `userId`; `undefined` for a notification, which gets no answer. */
export const answerMcp = (userId: string, body: unknown): Effect.Effect<McpAnswer | undefined> =>
  Effect.gen(function* () {
    const parsed = Message.safeParse(body);
    if (!parsed.success)
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: INVALID_REQUEST, message: "not a JSON-RPC request" },
      };
    const { id, method, params } = parsed.data;
    if (id === undefined) return undefined;
    const result = (value: unknown): McpAnswer => ({ jsonrpc: "2.0", id, result: value });
    const error = (code: number, message: string): McpAnswer => ({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
    if (method === "initialize") {
      const asked = params?.protocolVersion;
      return result({
        protocolVersion:
          typeof asked === "string" && PROTOCOLS.includes(asked) ? asked : LATEST_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      });
    }
    if (method === "ping") return result({});
    if (method === "tools/list")
      return result({
        tools: FOLIO_READ_TOOLS.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters,
          annotations: { readOnlyHint: true },
        })),
      });
    if (method === "tools/call") {
      const called = yield* callTool(userId, params);
      return called === undefined ? error(INVALID_PARAMS, "no such tool") : result(called);
    }
    return error(METHOD_NOT_FOUND, `${method} is not supported`);
  });
