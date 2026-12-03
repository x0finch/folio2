// Fake Anthropic Messages API for e2e: the assistant runs end to end offline, and deterministically.
// playwright.config.ts points ANTHROPIC_BASE_URL at this process and starts it as a webServer.
// Two endpoints, in the shapes `@effect/ai-anthropic` and the model listing read:
// - GET /v1/models lists two models (also how a key is checked); a key containing "rejected" gets 401.
// - POST /v1/messages answers every run with one `finish` tool call carrying the reply and a summary.
//   A prompt that contains "ECHO:<word>" is answered "ECHOED:<word>", so a spec can tell its own reply
//   from the assistant's unprompted first message, which gets a fixed greeting. One that contains
//   "GOALS:<words>" first asks to change the assistant's goals (an approval the owner then sees). One
//   that contains "REMEMBER:<word>" first keeps that word as a memory, when the run offers the tool.

import { createServer } from "node:http";

const PORT = Number(process.env.FAKE_ANTHROPIC_PORT ?? 3098);
const GREETING = "Hello from the fake model.";
const ECHO = /ECHO:([\w-]+)/;
const GOALS = /GOALS:([\w -]+)/;
const REMEMBER = /REMEMBER:([\w-]+)/;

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
    const goals = GOALS.exec(first);
    const remember = body.tools?.some((tool) => tool.name === "remember")
      ? REMEMBER.exec(first)
      : null;
    calls += 1;
    if (remember && (body.messages?.length ?? 0) === 1) {
      return json(res, 200, {
        id: `msg_fake_${calls}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content: [
          {
            type: "tool_use",
            id: `call_fake_${calls}`,
            name: "remember",
            input: { text: remember[1], source: "owner" },
          },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 120, output_tokens: 12 },
      });
    }
    if (goals && (body.messages?.length ?? 0) === 1) {
      return json(res, 200, {
        id: `msg_fake_${calls}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content: [
          {
            type: "tool_use",
            id: `call_fake_${calls}`,
            name: "propose_goals",
            input: { text: goals[1] },
          },
        ],
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: { input_tokens: 120, output_tokens: 12 },
      });
    }
    return json(res, 200, {
      id: `msg_fake_${calls}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [
        {
          type: "tool_use",
          id: `call_fake_${calls}`,
          name: "finish",
          input: {
            text: echo ? `ECHOED:${echo[1]}` : GREETING,
            summary: echo ? "Echoed the owner's word." : "Greeted the owner.",
          },
        },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 120, output_tokens: 12 },
    });
  }

  return json(res, 404, { type: "error", error: { type: "not_found_error", message: path } });
}).listen(PORT, () => {
  console.log(`fake-anthropic listening on ${PORT}`);
});
