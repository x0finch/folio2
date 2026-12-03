import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { connectPglite, migratePglite } from "@folio/db/pglite";
import { validateConfig } from "@/lib/server/platform/config";
import { attachDatabase } from "@/lib/server/platform/database";
import {
  renderAnswered,
  renderOutcome,
  renderRequest,
  renderState,
  renderTranscript,
} from "./render";
import {
  type Bench,
  BenchInputError,
  isChannelAction,
  isMcpAction,
  isTaskAction,
  type LogEntry,
  openBench,
} from "./session";

// The long-lived bench process: one session's database, host and pending model call, held between
// the driver's shell commands, which reach it over HTTP on localhost (see cli.mjs).

export interface DaemonOptions {
  readonly dir: string;
  readonly startAt: number;
  readonly timeZone?: string | undefined;
  readonly allowHosts: ReadonlyArray<string>;
  readonly skipIntro: boolean;
}

interface CommandBody {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly flags: Record<string, string | boolean>;
}

const DURATION = /^\+?(\d+(?:\.\d+)?)(s|m|h|d)$/;
const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const RESULT_ROWS_MAX = 200;

/** `+6h`, `90m`, `+1d`, or an ISO time to move to. */
const parseDelta = (value: string | undefined, now: number): number => {
  if (value === undefined) throw new BenchInputError("clock needs +<n><s|m|h|d> or an ISO time");
  const match = DURATION.exec(value);
  if (match) return Number(match[1]) * (UNIT_MS[match[2] ?? "s"] ?? 0);
  const at = Date.parse(value);
  if (Number.isNaN(at)) throw new BenchInputError(`not a duration or a time: ${value}`);
  return at - now;
};

const toPositional = (body: CommandBody): string => body.args.join(" ");

const run = async (bench: Bench, body: CommandBody, dir: string): Promise<string> => {
  const { command, flags } = body;
  switch (command) {
    case "hello": {
      const state = await bench.state();
      return [
        `Bench session ready in ${dir}`,
        `owner ${bench.userId}, ${state.conversation.items.length} item(s) in the thread`,
        renderOutcome(await bench.begin()),
      ].join("\n");
    }
    case "owner": {
      const { ignored, ...outcome } = await bench.owner(toPositional(body), flags);
      const note =
        ignored.length === 0
          ? []
          : [
              `Ignored flag(s) the send box does not take: ${ignored.map((k) => `--${k}`).join(", ")}`,
            ];
      return [...note, "Owner message sent.", renderOutcome(outcome)].join("\n\n");
    }
    case "wake":
      return renderOutcome(await bench.wake());
    case "clock": {
      const { at, due, swept } = await bench.clock(parseDelta(body.args[0], bench.now()));
      return [
        `Clock is now ${new Date(at).toISOString()}.`,
        ...(swept === undefined
          ? []
          : ["The hourly sweep ran and synced:", ...swept.map((line) => `  ${line}`)]),
        due.length === 0
          ? "Nothing is due."
          : `${due.length} event(s) due (${due.map((event) => event.kind).join(", ")}); run \`wake\` to let them fire.`,
      ].join("\n");
    }
    case "request": {
      const request = bench.request();
      return flags.json === true ? JSON.stringify(request, null, 2) : renderRequest(request);
    }
    case "respond":
      return renderAnswered(await bench.respond(toPositional(body)));
    case "approve":
    case "decline": {
      const id = body.args[0];
      if (id === undefined) throw new BenchInputError(`${command} needs a request id`);
      const note = typeof flags.note === "string" ? flags.note : undefined;
      const { result, ...outcome } = await bench.answer(
        id,
        command === "approve" ? "approve" : "deny",
        note,
      );
      return [`Answer ${result}.`, renderOutcome(outcome)].join("\n\n");
    }
    case "memory": {
      const [action, id, ...words] = body.args;
      if (id === undefined) throw new BenchInputError("memory needs edit or delete, and an id");
      if (action === "delete") {
        await bench.memoryDelete(id);
        return `Memory ${id} deleted.`;
      }
      if (action !== "edit") throw new BenchInputError(`unknown memory action: ${action}`);
      const until = flags.until;
      await bench.memoryEdit(id, words.join(" "), {
        importance: typeof flags.importance === "number" ? flags.importance : undefined,
        expiresAt:
          until === undefined || until === true
            ? undefined
            : until === "none" || until === false
              ? null
              : Date.parse(String(until)),
      });
      return `Memory ${id} edited.`;
    }
    case "skill": {
      const [action, id, ...words] = body.args;
      if (id === undefined)
        throw new BenchInputError(
          "skill needs edit, delete, enable, disable or restore, and an id",
        );
      const text = (flag: string | boolean | undefined) =>
        typeof flag === "string" ? flag : undefined;
      if (action === "edit") {
        await bench.skillEdit(id, {
          body: words.length === 0 ? undefined : words.join(" "),
          append: text(flags.append),
          name: text(flags.name),
          description: text(flags.description),
        });
        return `Skill ${id} edited.`;
      }
      if (
        action !== "delete" &&
        action !== "enable" &&
        action !== "disable" &&
        action !== "restore"
      )
        throw new BenchInputError(`unknown skill action: ${action}`);
      await bench.skillAction(action, id, words[0] === undefined ? undefined : Number(words[0]));
      return `Skill ${id}: ${action} done.`;
    }
    case "search": {
      const [url, title] = body.args;
      if (url === undefined || title === undefined)
        throw new BenchInputError("search needs a URL and a title");
      bench.search(url, title);
      return `The web search now finds ${url} ("${title}").`;
    }
    case "page": {
      const [url, file] = body.args;
      if (url === undefined || file === undefined)
        throw new BenchInputError("page needs a URL and a file holding its body");
      const type = typeof flags.type === "string" ? flags.type : "text/html; charset=utf-8";
      bench.page(url, readFileSync(file, "utf8"), type);
      return `${url} now answers with ${file} (${type}).`;
    }
    case "prices": {
      const moves: Record<string, number> = {};
      for (const arg of body.args) {
        const [symbol, value] = arg.split("=");
        const usd = Number(value);
        if (symbol === undefined || symbol === "" || !(usd > 0))
          throw new BenchInputError(`not <coin>=<usd>: ${arg}`);
        moves[symbol.toUpperCase()] = usd;
      }
      const quoted = await bench.prices(moves);
      return [
        `Prices quoted at ${new Date(bench.now()).toISOString()}:`,
        ...quoted.map(
          (quote) =>
            `  ${quote.symbol} ${quote.usd} USD (${quote.change24hPct.toFixed(2)}% in 24h)`,
        ),
      ].join("\n");
    }
    case "balance": {
      const [account, ...moves] = body.args;
      if (account === undefined || moves.length === 0)
        throw new BenchInputError('balance needs "<account>" and <coin>=<amount>');
      let holdings: ReadonlyArray<{ symbol: string; amount: number; protocol?: string }> = [];
      for (const move of moves) {
        const [symbol, value] = move.split("=");
        const amount = Number(value);
        if (symbol === undefined || symbol === "" || value === undefined || Number.isNaN(amount))
          throw new BenchInputError(`not <coin>=<amount>: ${move}`);
        holdings = bench.balance(account, symbol.toUpperCase(), amount);
      }
      return [
        `${account} now holds (its next sync reads this):`,
        ...holdings.map(
          (holding) =>
            `  ${holding.amount} ${holding.symbol}${holding.protocol ? ` in ${holding.protocol}` : ""}`,
        ),
      ].join("\n");
    }
    case "task": {
      const [action, id] = body.args;
      if (!isTaskAction(action) || id === undefined)
        throw new BenchInputError("task needs run, pause, resume or remove, and a task id");
      const outcome = await bench.task(action, id);
      return [`Task ${id}: ${action} done.`, renderOutcome(outcome)].join("\n\n");
    }
    case "file": {
      const [action, path] = body.args;
      if ((action !== "read" && action !== "delete") || path === undefined)
        throw new BenchInputError("file needs read or delete, and a path");
      if (action === "read") return await bench.fileRead(path);
      await bench.fileDelete(path);
      return `File ${path} deleted; the next run is told.`;
    }
    case "pin": {
      const [action, key] = body.args;
      if (action !== "dismiss" || key === undefined)
        throw new BenchInputError("pin needs dismiss and a pin key");
      await bench.pinDismiss(key);
      return `Pin ${key} dismissed.`;
    }
    case "channel": {
      const [action, kind] = body.args;
      if (!isChannelAction(action) || kind === undefined)
        throw new BenchInputError(
          "channel needs connect, default, test or disconnect, and telegram, email or webhook",
        );
      const text = (flag: string | boolean | undefined) =>
        typeof flag === "string" ? flag : undefined;
      return bench.channel(action, kind, { url: text(flags.url), secret: text(flags.secret) });
    }
    case "mcp": {
      const [action, name] = body.args;
      if (!isMcpAction(action) || name === undefined)
        throw new BenchInputError("mcp needs add, test, on, off or remove, and a name");
      const text = (flag: string | boolean | undefined) =>
        typeof flag === "string" ? flag : undefined;
      return bench.mcpServer(action, name, { url: text(flags.url), token: text(flags.token) });
    }
    case "telegram": {
      const chat = typeof flags.chat === "number" ? flags.chat : undefined;
      const { status, ...outcome } = await bench.telegram(toPositional(body), chat);
      return [
        `Telegram posted the message to the app (HTTP ${status}).`,
        renderOutcome(outcome),
      ].join("\n\n");
    }
    case "state": {
      const state = await bench.state();
      return flags.json === true ? JSON.stringify(state, null, 2) : renderState(state);
    }
    case "sql": {
      const rows = await bench.sql(toPositional(body));
      const shown = rows.slice(0, RESULT_ROWS_MAX).map((row) => JSON.stringify(row));
      const more = rows.length > RESULT_ROWS_MAX ? [`… ${rows.length - RESULT_ROWS_MAX} more`] : [];
      return [`${rows.length} row(s)`, ...shown, ...more].join("\n");
    }
    case "transcript": {
      const out = typeof flags.out === "string" ? flags.out : join(dir, "transcript.md");
      writeFileSync(out, renderTranscript(bench.log(), await bench.state()));
      return `Transcript written to ${out}`;
    }
    default:
      throw new BenchInputError(`unknown command: ${command}`);
  }
};

const readBody = async (request: IncomingMessage): Promise<string> => {
  let raw = "";
  for await (const chunk of request) raw += String(chunk);
  return raw;
};

/** Serves the session; resolves once `stop` has closed it. */
export const serve = async (options: DaemonOptions): Promise<void> => {
  // What a deployment supplies; none of it leaves this process.
  process.env.NODE_ENV = "development";
  process.env.DATABASE_URL = `pglite://${join(options.dir, "pg")}`;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
  process.env.SECRETS_KEY = randomBytes(32).toString("base64");
  process.env.LOG_LEVEL ??= "warning";
  // The pro tier's rate gate: keyless spaces calls seconds apart in real time. The canned price
  // source answers the pro host and ignores the key.
  process.env.COINGECKO_PRO_API_KEY = "bench-fake-coingecko-key";
  // Every channel offered: the canned provider, Telegram and webhook answer in-process.
  process.env.RESEND_API_KEY = "re_bench_fake_key";
  process.env.EMAIL_FROM = "Folio <assistant@bench.invalid>";
  process.env.PUBLIC_URL = "https://folio.bench.invalid";
  validateConfig();

  const pg = new PGlite(join(options.dir, "pg"));
  const connection = connectPglite(pg);
  await migratePglite(connection);
  attachDatabase(connection);

  const exec = async (text: string, ...params: unknown[]) => {
    let n = 0;
    const { rows } = await pg.query<Record<string, unknown>>(
      text.replace(/\?/g, () => `$${++n}`),
      params,
    );
    return rows;
  };
  // A transaction holds the single connection, so a drain cannot interleave a write into it.
  const readOnly = (text: string) =>
    pg.transaction(async (tx) => {
      await tx.query("SET TRANSACTION READ ONLY");
      const { rows } = await tx.query<Record<string, unknown>>(text);
      await tx.rollback();
      return rows;
    });

  const logFile = join(options.dir, "log.jsonl");
  const bench = await openBench({
    startAt: options.startAt,
    timeZone: options.timeZone,
    allowHosts: options.allowHosts,
    skipIntro: options.skipIntro,
    exec,
    readOnly,
    onLog: (entry: LogEntry) => appendFileSync(logFile, `${JSON.stringify(entry)}\n`),
  });

  const token = randomBytes(16).toString("hex");
  let queue: Promise<unknown> = Promise.resolve();
  let stopped = () => {};
  const done = new Promise<void>((resolve) => {
    stopped = resolve;
  });
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const reply = (status: number, output: string) => {
      response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
      response.end(output);
    };
    if (request.headers["x-bench-token"] !== token) return reply(403, "wrong bench token");
    // One command at a time: each waits for the session to settle before the next reads it.
    queue = queue.then(async () => {
      try {
        const body = JSON.parse(await readBody(request)) as CommandBody;
        if (body.command === "stop") {
          reply(200, "Bench session stopped.");
          await bench.close();
          server.close();
          await pg.close();
          rmSync(join(options.dir, "state.json"), { force: true });
          stopped();
          return;
        }
        reply(200, await run(bench, body, options.dir));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reply(error instanceof BenchInputError ? 400 : 500, message);
      }
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    writeFileSync(
      join(options.dir, "state.json"),
      JSON.stringify({ pid: process.pid, port, token, startedAt: options.startAt }),
    );
  });
  return done;
};
