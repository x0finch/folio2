// Fake Anthropic Messages API for e2e: the assistant runs end to end offline, and deterministically.
// playwright.config.ts points ANTHROPIC_BASE_URL at this process and starts it as a webServer.
// Two endpoints, in the shapes `@effect/ai-anthropic` and the model listing read:
// - GET /v1/models lists two models (also how a key is checked); a key containing "rejected" gets 401.
// - A tool the run was not handed is first loaded with `load_tools`, then used on the next turn.
// - POST /v1/messages answers every run with one `finish` tool call carrying the reply and a summary,
//   as server-sent events when the request asks to stream (the assistant's runs do), else as one body.
//   A prompt that contains "ECHO:<word>" is answered "ECHOED:<word>", so a spec can tell its own reply
//   from the assistant's unprompted first message, which gets a fixed greeting. One that contains
//   "REMEMBER:<word>" first writes that word to memory/MEMORY.md, when the run may write files.
//   One that contains "TOOLS" works through a few tools first (the overview, the holdings, a pin on
//   the overview, a report it writes, a skill it writes), one per turn, and names the exchange "A first look", so the thread has a run with tool calls to show. One that contains
//   "NAME:<word>" first saves that word as the assistant's name. One that contains "CALLME" first asks
//   for an address to be called at, and answers with that address. A run started by such a call
//   (its prompt begins "[Watch]") is answered "HEARD", so a spec can tell it arrived.

import { createServer } from "node:http";

const PORT = Number(process.env.FAKE_ANTHROPIC_PORT ?? 3098);
const GREETING = "Hello from the fake model.";
const LOOKED = "I looked at your portfolio and pinned one line on your overview.";
const ECHO = /ECHO:([\w-]+)/;
const REMEMBER = /REMEMBER:([\w-]+)/;
const TOOLS = /\bTOOLS\b/;
const NAME = /NAME:([\w-]+)/;
const CALLME = /\bCALLME\b/;
const ADDRESS = /https?:[^"\\\s]+assistant-inbox\/[0-9a-f]+/;
const HEARD = "HEARD";
const TOOL_STEPS = [
  { name: "get_overview", input: {} },
  { name: "get_holdings", input: { limit: 5 } },
  {
    name: "pin",
    input: {
      place: "overview",
      text: "Most of your money sits in one place",
      why: "Concentration is the main risk I see.",
    },
  },
  {
    name: "write_file",
    input: {
      path: "reports/first-look.md",
      content: "# First look\n\nMost of your money sits in one place.\n",
    },
  },
  {
    name: "write_file",
    input: {
      path: "skills/first-look.md",
      content: "How to take a first look.\n\n1. Read the overview.\n2. Read the holdings.\n",
    },
  },
];

const MODELS = [
  {
    type: "model",
    id: "fake-claude-large",
    display_name: "Fake Claude Large",
    created_at: "2026-02-01T00:00:00Z",
  },
  {
    type: "model",
    id: "fake-claude-small",
    display_name: "Fake Claude Small",
    created_at: "2026-01-01T00:00:00Z",
  },
];

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const readBody = async (req) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw;
};

let calls = 0;

const ARGUMENT_PIECE_CHARS = 16;

const pieces = (text) =>
  Array.from({ length: Math.ceil(text.length / ARGUMENT_PIECE_CHARS) }, (_, index) =>
    text.slice(index * ARGUMENT_PIECE_CHARS, (index + 1) * ARGUMENT_PIECE_CHARS),
  );

// The message as Anthropic streams it: the tool call's arguments arrive as pieces of JSON text.
const eventsOf = (message) => [
  {
    type: "message_start",
    message: {
      ...message,
      content: [],
      stop_reason: null,
      usage: { ...message.usage, output_tokens: 1 },
    },
  },
  ...message.content.flatMap((block, index) => [
    { type: "content_block_start", index, content_block: { ...block, input: {} } },
    ...pieces(JSON.stringify(block.input)).map((partial) => ({
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: partial },
    })),
    { type: "content_block_stop", index },
  ]),
  {
    type: "message_delta",
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: message.usage.output_tokens },
  },
  { type: "message_stop" },
];

const toolUse = (res, body, name, input) => {
  const message = {
    id: `msg_fake_${calls}`,
    type: "message",
    role: "assistant",
    model: body.model,
    content: [{ type: "tool_use", id: `call_fake_${calls}`, name, input }],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 120, output_tokens: 12 },
  };
  if (body.stream !== true) return json(res, 200, message);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const event of eventsOf(message))
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
};

createServer(async (req, res) => {
  const path = new URL(req.url, `http://localhost:${PORT}`).pathname;

  if (path === "/ping") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }

  if (String(req.headers["x-api-key"] ?? "").includes("rejected")) {
    return json(res, 401, {
      type: "error",
      error: { type: "authentication_error", message: "invalid x-api-key" },
    });
  }

  if (req.method === "GET" && path === "/v1/models") {
    return json(res, 200, {
      data: MODELS,
      has_more: false,
      first_id: MODELS[0].id,
      last_id: MODELS.at(-1).id,
    });
  }

  if (req.method === "POST" && path === "/v1/messages") {
    const raw = await readBody(req);
    const body = JSON.parse(raw);
    const first = JSON.stringify(body.messages?.at(0) ?? "");
    const echo = ECHO.exec(first);
    const remember = body.tools?.some((tool) => tool.name === "write_file")
      ? REMEMBER.exec(first)
      : null;
    calls += 1;
    const offered = (name) => body.tools?.some((tool) => tool.name === name);
    // Tools outside the everyday ones are loaded by name first, as a real model does.
    const wanted = TOOLS.test(first)
      ? TOOL_STEPS.map((step) => step.name)
      : CALLME.test(first)
        ? ["wait_for_calls"]
        : NAME.test(first)
          ? ["set_name"]
          : [];
    const missing = wanted.filter((name) => !offered(name));
    if (missing.length > 0 && body.messages?.length === 1 && offered("load_tools"))
      return toolUse(res, body, "load_tools", { names: missing });
    const loads = JSON.stringify(body.messages ?? []).includes('"name":"load_tools"') ? 1 : 0;
    const turn = ((body.messages?.length ?? 1) - 1) / 2 - loads;
    const step = TOOLS.test(first) ? TOOL_STEPS[turn] : undefined;
    if (step && offered(step.name)) return toolUse(res, body, step.name, step.input);
    if (CALLME.test(first) && turn === 0 && offered("wait_for_calls"))
      return toolUse(res, body, "wait_for_calls", { note: "Tell me what my monitor reports" });
    const address = CALLME.test(first) ? ADDRESS.exec(JSON.stringify(body.messages)) : null;
    const name = NAME.exec(first);
    if (name && turn === 0 && offered("set_name"))
      return toolUse(res, body, "set_name", { name: name[1] });
    if (remember && (body.messages?.length ?? 0) === 1) {
      return toolUse(res, body, "write_file", {
        path: "memory/MEMORY.md",
        content: `- ${remember[1]}\n`,
      });
    }
    return toolUse(res, body, "finish", {
      text: address
        ? `Call me at ${address[0]}`
        : first.includes("[Watch]")
          ? HEARD
          : echo
            ? `ECHOED:${echo[1]}`
            : TOOLS.test(first)
              ? LOOKED
              : GREETING,
      summary: echo ? "Echoed the owner's word." : "Greeted the owner.",
      ...(TOOLS.test(first) && { topic: "A first look" }),
    });
  }

  return json(res, 404, { type: "error", error: { type: "not_found_error", message: path } });
}).listen(PORT, () => {
  console.log(`fake-anthropic listening on ${PORT}`);
});
