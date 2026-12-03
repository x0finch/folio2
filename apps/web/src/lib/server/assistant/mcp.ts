import { decrypt, encrypt } from "@folio/connectors-basic";
import { type AssistantMcpServerRow, Database, InvalidInput } from "@folio/db";
import { Clock, Effect } from "effect";
import { z } from "zod";
import { config } from "@/lib/server/platform/config";
import { serverFn } from "@/lib/server/server-fn";
import { webhookUrlProblem } from "./channel-senders";
import { listMcpTools, type McpTarget, type McpToolSpec } from "./mcp-client";
import { lastCharsOf } from "./model-keys";

// The owner's remote MCP servers: added by URL with an optional bearer token, checked by listing
// their tools, then enabled. The token is sealed with SECRETS_KEY and leaves the server only as its
// last four characters; the model never sees it.

/** Servers one owner may connect. */
const MAX_MCP_SERVERS = 5;
const MAX_URL_CHARS = 2_000;
const MAX_TOKEN_CHARS = 4_000;

// Short, so `<server>__<tool>` stays within the 64 characters a tool name may have.
const ServerName = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{0,19}$/, "lowercase letters, digits and dashes, at most 20");

const ServerUrl = z
  .string()
  .trim()
  .max(MAX_URL_CHARS)
  .refine((raw) => {
    const url = URL.parse(raw);
    return (
      url !== null &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" &&
      url.password === ""
    );
  }, "an http(s) URL without a user name or password");

export const AddMcpServerInput = z.object({
  name: ServerName,
  url: ServerUrl,
  token: z.string().trim().max(MAX_TOKEN_CHARS).optional(),
});
export const McpServerNameInput = z.object({ name: ServerName });
export const SetMcpServerEnabledInput = z.object({ name: ServerName, enabled: z.boolean() });

export const parseMcpTools = (stored: string): ReadonlyArray<McpToolSpec> => {
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed) ? (parsed as ReadonlyArray<McpToolSpec>) : [];
};

/** The server's address and its token, opened only for the request about to use it. */
export const mcpTargetOf = (
  row: Pick<AssistantMcpServerRow, "url" | "sealedToken">,
): Effect.Effect<McpTarget, string> =>
  row.sealedToken === null
    ? Effect.succeed({ url: row.url, token: undefined })
    : Effect.tryPromise({
        try: () => decrypt(row.sealedToken ?? "", config("SECRETS_KEY")),
        catch: () => "the token no longer opens; add the server again",
      }).pipe(Effect.map((token) => ({ url: row.url, token })));

const viewOf = (row: AssistantMcpServerRow) => ({
  name: row.name,
  url: row.url,
  enabled: row.enabled,
  tokenLast4: row.tokenLast4,
  tools: parseMcpTools(row.tools).map((tool) => ({
    name: tool.name,
    description: tool.description,
  })),
  checkedAt: row.checkedAt,
  checkError: row.checkError,
});

const serverNamed = (name: string) =>
  Effect.gen(function* () {
    const servers = yield* (yield* Database).assistant.mcpServers();
    const row = servers.find((server) => server.name === name);
    if (row === undefined) return yield* new InvalidInput({ what: "MCP server", why: "not found" });
    return row;
  });

/** Lists the server's tools now and keeps what it found, or why it failed. */
const check = (name: string, target: Effect.Effect<McpTarget, string>) =>
  Effect.gen(function* () {
    const checkedAt = yield* Clock.currentTimeMillis;
    const listed = yield* Effect.result(Effect.flatMap(target, listMcpTools));
    const store = (yield* Database).assistant;
    yield* store.putMcpServer(
      listed._tag === "Success"
        ? { name, tools: JSON.stringify(listed.success), checkedAt, checkError: null }
        : { name, checkedAt, checkError: listed.failure },
    );
    return viewOf(yield* serverNamed(name));
  });

export const handleGetMcpServers = serverFn("getMcpServers")(function* () {
  return (yield* (yield* Database).assistant.mcpServers()).map(viewOf);
});

/** Kept off until the owner has seen its tools and turned it on. */
export const handleAddMcpServer = serverFn("addMcpServer")(function* (
  data: z.infer<typeof AddMcpServerInput>,
) {
  // Refused here when it names a private address; the guard refuses one it resolves to as well.
  const problem = webhookUrlProblem(data.url);
  if (problem !== undefined) return yield* new InvalidInput({ what: "url", why: problem });
  const store = (yield* Database).assistant;
  const servers = yield* store.mcpServers();
  if (servers.some((server) => server.name === data.name))
    return yield* new InvalidInput({ what: "MCP server", why: "one by that name exists" });
  if (servers.length >= MAX_MCP_SERVERS)
    return yield* new InvalidInput({
      what: "MCP server",
      why: `at most ${MAX_MCP_SERVERS} can be connected`,
    });
  const token = data.token === undefined || data.token === "" ? undefined : data.token;
  const sealedToken =
    token === undefined ? null : yield* Effect.promise(() => encrypt(token, config("SECRETS_KEY")));
  yield* store.putMcpServer({
    name: data.name,
    url: data.url,
    sealedToken,
    tokenLast4: token === undefined ? null : lastCharsOf(token),
    enabled: false,
  });
  return yield* check(data.name, Effect.succeed({ url: data.url, token }));
});

export const handleCheckMcpServer = serverFn("checkMcpServer")(function* (
  data: z.infer<typeof McpServerNameInput>,
) {
  const row = yield* serverNamed(data.name);
  return yield* check(data.name, mcpTargetOf(row));
});

/** Only a server whose tools were read can be turned on. */
export const handleSetMcpServerEnabled = serverFn("setMcpServerEnabled")(function* (
  data: z.infer<typeof SetMcpServerEnabledInput>,
) {
  const row = yield* serverNamed(data.name);
  if (data.enabled && (row.checkError !== null || parseMcpTools(row.tools).length === 0))
    return yield* new InvalidInput({
      what: "MCP server",
      why: "its tools could not be read; test it first",
    });
  yield* (yield* Database).assistant.putMcpServer({ name: data.name, enabled: data.enabled });
  return viewOf(yield* serverNamed(data.name));
});

export const handleRemoveMcpServer = serverFn("removeMcpServer")(function* (
  data: z.infer<typeof McpServerNameInput>,
) {
  const removed = yield* (yield* Database).assistant.removeMcpServer(data.name);
  if (!removed) return yield* new InvalidInput({ what: "MCP server", why: "not found" });
  return { name: data.name };
});
