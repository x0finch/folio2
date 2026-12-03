// The bench's command line: `start` launches a session process (daemon.mjs); every other command
// is sent to it and its answer printed. Plain JavaScript, so a command costs no TypeScript load.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(webRoot, "../..");
const START_TIMEOUT_MS = 180_000;
const POLL_MS = 250;
const LOG_TAIL_CHARS = 4_000;

const USAGE = `Usage: pnpm --filter @folio/web bench <command> [args] [--flag[=value]]

  start [--tz=<IANA zone>] [--at=<ISO time>] [--allow-host=<host,host>] [--skip-intro]
                         a fresh session (a running one must be stopped first)
  owner "<text>" [--model=<ref>] [--<input>=<value>]
                         the owner writes to the assistant
  request [--json]       the model call waiting for you, exactly as the brain sent it
  respond '<json>'       answer it: {"text": "...", "calls": [{"name": "...", "input": {...}}]}
                         ('-' reads the JSON from stdin)
  wake                   run what is due now, as the host's tick would
  clock <+6h|+30m|+1d|ISO>
                         move bench time forward; past half past an hour the sweep syncs (then \`wake\`)
  prices [<COIN>=<usd> ...]
                         the market moves for the canned exchange and price source; Folio reads it
                         at the next sync. Its 24h move is against a day before
  balance "<account>" <COIN>=<amount> ...
                         what a synced account holds from now on, read at its next sync
  task <run|pause|resume|remove> <id>
                         the owner presses a button on the Tasks tab
  pin dismiss <key>      the owner takes a pin down (Overview or the Pins tab)
  approve <id> [--note=<text>] / decline <id> [--note=<text>]
  memory edit <id> "<text>" [--importance=<1-5>] [--until=<ISO time|none>]
  memory delete <id>     the owner changes a memory on the manage screen
  skill edit <id> ["<new body>"] [--append=<line>] [--name=<text>] [--description=<text>]
  skill enable|disable|delete <id> / skill restore <id> <version>
                         the owner changes a skill on the manage screen
  channel connect <telegram|email|webhook> [--url=<url>] [--secret=<text>]
  channel <default|test|disconnect> <kind>
                         the owner on the Channels screen in Settings
  mcp add <name> [--url=<url>] [--token=<text>]
  mcp <test|on|off|remove> <name>
                         the owner on the MCP servers screen in Settings
  telegram "<text>" [--chat=<id>]
                         the owner writes from Telegram; it reaches the app through the webhook route
  file <read|delete> <path>
                         the owner opens or deletes one of the assistant's files on the Data tab
  search <url> "<title>"  the provider's web search finds that page for a query naming a word of it
  page <url> <absolute file> [--type=<content type>]
                         the web answers that exact URL with the file (default text/html)
  state [--json]         what the owner can see and what the assistant keeps
  sql "<select ...>"     a read-only query on the session database
  transcript [--out=<file>]
                         the whole session as markdown for a reviewer
  stop                   end the session process

  --dir=<path> (any command) picks the session directory; default $FOLIO_BENCH_DIR or .scratch/bench.`;

// A handler's input is typed, so `--private=true` must reach it as a boolean.
const typed = (value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
};

const parse = (argv) => {
  const args = [];
  const flags = {};
  for (const token of argv) {
    if (!token.startsWith("--") || token === "--") {
      args.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq === -1) flags[token.slice(2)] = true;
    else flags[token.slice(2, eq)] = typed(token.slice(eq + 1));
  }
  return { args, flags };
};

const readStdin = async () => {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
};

const sessionOf = (dir) => {
  const file = join(dir, "state.json");
  if (!existsSync(file)) return undefined;
  const state = JSON.parse(readFileSync(file, "utf8"));
  try {
    process.kill(state.pid, 0);
    return state;
  } catch {
    return undefined;
  }
};

const send = async (session, command, args, flags) => {
  const response = await fetch(`http://127.0.0.1:${session.port}/`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-bench-token": session.token },
    body: JSON.stringify({ command, args, flags }),
  });
  const output = await response.text();
  if (!response.ok) {
    console.error(output);
    process.exit(1);
  }
  console.log(output);
};

const tail = (file) => (existsSync(file) ? readFileSync(file, "utf8").slice(-LOG_TAIL_CHARS) : "");

const start = async (dir, flags) => {
  if (sessionOf(dir)) {
    console.error(`A session is running in ${dir}; \`stop\` it first or pass --dir.`);
    process.exit(1);
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const startAt = typeof flags.at === "string" ? Date.parse(flags.at) : Date.now();
  if (Number.isNaN(startAt)) {
    console.error(`--at is not a time: ${flags.at}`);
    process.exit(1);
  }
  const options = {
    dir,
    startAt,
    timeZone: typeof flags.tz === "string" ? flags.tz : undefined,
    allowHosts: typeof flags["allow-host"] === "string" ? flags["allow-host"].split(",") : [],
    skipIntro: flags["skip-intro"] === true,
  };
  const logFile = join(dir, "daemon.log");
  const log = openSync(logFile, "a");
  const child = spawn(
    process.execPath,
    [join(webRoot, "bench/daemon.mjs"), JSON.stringify(options)],
    { cwd: webRoot, detached: true, stdio: ["ignore", log, log] },
  );
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  child.unref();
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (!sessionOf(dir)) {
    if (exited || Date.now() > deadline) {
      console.error(`The bench session did not start. Its log:\n${tail(logFile)}`);
      process.exit(1);
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
  await send(sessionOf(dir), "hello", [], {});
};

const [command, ...rest] = process.argv.slice(2);
const { args, flags } = parse(rest);
const dir = resolve(
  typeof flags.dir === "string"
    ? flags.dir
    : (process.env.FOLIO_BENCH_DIR ?? join(repoRoot, ".scratch", "bench")),
);
delete flags.dir;

if (command === undefined || command === "help" || flags.help === true) {
  console.log(USAGE);
} else if (command === "start") {
  await start(dir, flags);
} else {
  const session = sessionOf(dir);
  if (!session) {
    console.error(`No bench session is running in ${dir}; \`start\` one.`);
    process.exit(1);
  }
  const body = command === "respond" && args[0] === "-" ? [await readStdin()] : args;
  await send(session, command, body, flags);
}
