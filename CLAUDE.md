# Folio

Self-hosted crypto portfolio tracker: on-chain wallets, Bitcoin, CEX, perp DEX and manual assets in one dashboard. Roadmap: [docs/roadmap.md](docs/roadmap.md). Deploy: [apps/web/DEPLOY.md](apps/web/DEPLOY.md).

## Language and comments (overrides everything)
- Talk to the maintainer in Chinese: short, answer first, plain words, honest over brief.
- Everything in the repo is English: comments, docs, test names, commits, issues, PRs.
- Comments only say what the code can't: the *why* behind a non-obvious choice (platform limits, upstream quirks, workarounds, invariants). One or two lines. No restating code, no history, no issue/PR refs. Prefer a better name over a comment. Tool directives (`biome-ignore`, `/// <reference>`, `@ts-expect-error`) stay.

## Stack
TanStack Start + Vite, one Node process (`apps/web/server.mjs`) in Docker; Postgres 16+ via Drizzle (`postgres.js`; PGlite in tests and `pglite://` dev); better-auth; Effect 4, pinned `~4.1` (`effect/http` `HttpClient` for outbound); pnpm monorepo; TypeScript 7 strict; Vitest 4; Biome; knip.

## Architecture rules
- Contract-first: every upstream implements a port from `@folio/upstream-basic` (`BalanceUpstream`, `PriceUpstream`, …) and fails only with its six `UpstreamError` tiers.
- Test-first: adapters get tests against recorded fixtures (`tests/fixtures/`); parsers get golden tests. Tests live in each package's `tests/`.
- Every upstream lives in `@folio/upstreams`, one folder each (`src/balance/<id>/`, `src/market/<id>/`: `constants.ts`, `api.ts`, `parse.ts`, `upstream.ts`), declared with `defineUpstream` (keys, base override, limits) and run by `src/runtime/`. Never per-upstream packages; `@folio/connectors` holds account kinds only (creds + which upstreams serve them).
- Upstreams read deployment keys only through `defineUpstream` `keys`: a missing key is `auth` before any request. Retries stay in `@folio/sync`.
- `@folio/db` exports only user-scoped ops via one `Database` service (`(yield* Database).accounts.list()`); reference data via one `Oracle`. Methods take no user param — ops read `CurrentUser` when they run; only `apps/web/src/lib/server/runtime.ts` provides it. Any table with an owner is user-scoped; only `global_token_ref_index` and `token_daily_prices` aren't.
- Merge holdings only by `tokens.id`, never by symbol.
- `tokenRef` (`<namer>/<localName>`) only at connector/oracle boundaries, built and parsed via `@folio/oracle-ref`. A balance's `platform` (chain or venue) is fixed when its snapshot row is written: for synced accounts it is the namer of the ref the balance upstream built, which must name where it found the balance (`platformOf` in `@folio/sync`); manual rows use `manual`, since their refs name a price source. Readers use the stored column and never derive platform from a ref.
- `kind` (`spot` / `defi` / `perp_equity` / `perp_position`) only drives shared logic; display-only details go in a `Note`.
- Store and aggregate in USD; display currency is presentation only.
- CoinGecko is known only to `@folio/upstreams` (`src/market/coingecko/`); `@folio/oracle` depends on no upstream implementation, only on the ports in `@folio/upstream-basic`.
- Manual accounts write no snapshots (computed from the ledger). Multi-wallet CEX sync is best-effort (failed wallet → account Note).
- Assistant (`@folio/bot` kernel, `@folio/bot-effect-ai` brain): wired in `lib/server/assistant/`. One host per process (`platform/assistant.ts`), ticked from `platform/process.ts`; handlers reach their user's bot only via `currentAssistant` from `runtime.ts`, and only once the user has a key and a default (asking the host creates a bot, and created bots get ticked). Its tools call the pages' handlers as the bot's owner (`forUser`). Model keys are sealed with `SECRETS_KEY`, opened only inside `ModelSource.resolve` / listing / checking, and shown as last 4. Provider HTTP runs untraced (`withProviderHttp`). Assistant tables stay out of the data-version triggers.
- Before building an assistant capability, start from how Claude's own products do it: few general tools, plain files the model reads and writes, no keyword rules, no form of address, a plain bottom-anchored chat. Verify interactions by recording the screen and watching the motion, not by still screenshots.
- Scope on the server (`portfolioId`), never filter on the client.
- Keep requests fast: authed pages `ssr: false`; sync precomputes into `user_cache`. Freshness: triggers bump `user_data_version` on every owner-table write and the client refetches by `REFRESH_MAP` (`lib/queries/refresh.ts`); work that may outlive the response goes through `afterResponse`.
- Background jobs: the `jobs` table and one in-process worker, one job at a time, idempotent; each kind is a `defineJob` next to its handler, listed once in `lib/server/jobs/registry.ts`, with its own attempts and timeout. A db op that starts or ends work takes the jobs it implies as a parameter and inserts them in its own transaction (outbox); wake the worker after commit. A sync round is one `sync-round` job that runs its pending accounts at `SYNC_CONCURRENCY` and settles each in the round as it finishes. Schedules (`lib/server/schedules/list.ts`) are an in-process timer that records each finished tick, so a missed one runs once at start.
- Only `apps/web/src/lib/server/platform/` touches the process: environment, database connection, job queue, timers, caches, outbound guard. Nothing imports `cloudflare:*` (`tests/platform-seam.test.ts`).

## Packages
- Create a package only when needed. Internal packages export `./src/index.ts`, no build; depend via `workspace:*`.
- Deps used by ≥2 packages use `catalog:` (`pnpm check:catalog`); peerDependencies stay out.
- No TS project references; tsconfigs extend `../../tsconfig.base.json`. Each package has its own `vitest.config.ts` + `"test": "vitest run"`.

## Code
- No import extensions. `apps/web`: `@/` across dirs, `./` within; packages use relative paths. Every resolver config needs `resolve: { tsconfigPaths: true }`.
- kebab-case files; `PascalCase` components/types, `camelCase` functions, `UPPER_SNAKE` constants. Name magic numbers; env-specific → env, stable → `constants.ts`.
- Prefer mature libraries (maintained, worth it, no conflicts).
- Factories and closures, not classes (Effect services excepted). No logic-free wrappers. Guard clauses.
- Read configuration through `platform/config.ts` (`config(key)`) at call time, never at module load; every key is declared there and validated once at start-up.
- Outside Effect, call global `fetch` directly; mock with `vi.spyOn(globalThis, "fetch")`. Inside Effect, use `HttpClient` (keeps the abort signal); `FolioHttpClient` reads the global `fetch` per call, so the same spy works.

### apps/web boundaries
- Client code value-imports only contract packages (`@folio/connectors-basic`, `@folio/oracle-basic`). Effect Tags go in subpaths (`/ports`) so `effect` stays out of the client bundle.
- Node built-ins and `lib/server/platform` in client-imported modules only inside `createServerFn` handlers.
- `lib/core` pure client-callable; `lib/hooks`, `lib/i18n`, `lib/queries` client-only; `lib/server/<resource>/index.ts` is the server-fn surface (`createServerFn().middleware([requireAuth]).validator(Input).handler(runEffect(handleX))`, `handleX = serverFn("x")(…)` (the label the timing log and span tree show)); the rest of `lib/server` is server-only. No files at the top of `lib/`.
- Handlers return Effects; `runtime.ts` runs them and supplies the user.
- Node-tested pure logic never shares a file with a handler.
- Keep a page's pieces together; shared dirs only for genuinely generic parts.

### UI
- Visual and interaction rules: [DESIGN.md](DESIGN.md). Check the rendered page in a browser, not computed values.
- `@folio/ui` = beUI (Framer Motion). Never Radix / Base UI / their dependents (e.g. `vaul`).
- beUI via `pnpm dlx shadcn@latest add @beui/<name>`; never edit its internals. Read the component's page on beui.dev before using it; don't guess. beUI lacks it → compose from beUI components, no other source.
- Icons: `reicon-react` only.
- Design tokens only, no arbitrary values; motion via `lib/ease.ts`. Data-viz SVG uses `--chart-*` tokens.
- Money and quantities render through `<Sensitive>`.
- Page entrance animations move only `opacity` and `y`.

### React
- Server data via react-query: `queryOptions` in `lib/queries/<domain>.ts`, loaders only prefetch, components `useSuspenseQuery`. Invalidate hierarchical keys after every mutation; never `router.invalidate()`.
- The five pages (overview, accounts, insights, assistant, settings) are one route kept alive with `<Activity>`; URL carries only `?portfolio` and `?focus`.
- No `useEffect` for fetching or derived state.

### Effect
- Swappable things (HTTP, cache, signer) are services, not config fields; no callbacks in config.
- Use `Layer.sync`, not `Layer.succeed(tag, make())`. No `Scope` without a resource.
- Service signatures never expose their dependencies (capture context at build), except `DbRequest`.
- Derive service types from the implementation: `class X extends Context.Service<X>()("pkg/X", { make })` with `static readonly layer = Layer.effect(this, this.make)`; the shape type is `X["Service"]`; annotate method return types. Name with role suffix (`Store`, `Upstream`, `Source`, `Client`); never `Resolver`.
- Errors split by what the consumer must distinguish; match `_tag`; unhandled → defect. `NotFound` covers "not yours".
- Degrade with typed `catch` / `catchTag` + `logWarning`, never blanket try/catch. Retry whole business operations in `@folio/sync`.
- The app runtime is built once per process. What every request and job must share (the connection pool, upstream rate budgets, reference caches) is process-level; only the user (`CurrentUser`) is per-request.
- `HttpClient` spans record full URLs/headers by default — record by allowlist and test what's absent.

### Tests
- What earns a test, where it goes and how to check it can fail: `.claude/skills/testing/SKILL.md`. Read it before writing or deleting a test.
- Don't unit-test vendored beUI. Scenario tests (`apps/web/tests/server/scenarios.test.ts`) assert what was stored, its values, and what the screen shows; break the covered line to confirm the test goes red.
- `apps/web`: `*.test.ts` → node, `*.test.tsx` → jsdom.
- Never assert wall-clock time; use fake timers / `TestClock`.
- Database tests run on PGlite, a fresh migrated database per file (`packages/db/tests/harness.ts`, `apps/web/tests/server/_kit/database.ts`), loaded from an image the `globalSetup` migrates once per run (`packages/db/tests/pglite-image/`); `FOLIO_TEST_POSTGRES_URL` runs `@folio/db` against a real server, as CI does.
- No `@effect/vitest`; use `TestClock` from `effect/testing`.

## Platform gotchas
- Root vitest `test.projects` globs config files (`packages/**/vitest.config.ts`), not dirs.
- TS7: nothing may `import typescript`; never use `baseUrl`, `downlevelIteration`, ES5, AMD/UMD/SystemJS, `moduleResolution: node*/classic`, `esModuleInterop: false`. `paths` is fine.
- Byte arrays for Web Crypto: `Uint8Array<ArrayBuffer>`.
- Migrations: `pnpm --filter @folio/db db:generate`; the app applies them at start-up. Never `drizzle-kit migrate` / `push`. Column renames need a TTY (drive `drizzle-kit generate` with `expect`). New owner tables must be decided in/out of the data-version triggers (`db:triggers`).
- Multi-statement writes go in one transaction; per-user writes that must not interleave take the user's advisory lock (`packages/db`). Postgres refuses to touch a row twice in one upsert: dedupe first.
- Column types and every SQLite → Postgres translation: `packages/db/README.md`. JSON stays `text` (jsonb reorders keys); `text` rejects NUL bytes.
- PGlite is single-connection: concurrency bugs only show on a real server.
- better-auth: one lazy module-level instance; no auth calls at module load; `cookieCache` on (5 min); auth schema is hand-written (CLI doesn't work). Behind a proxy it needs `CLIENT_IP_HEADER` or `TRUSTED_PROXIES`, or rate limits are shared.
- Server routes: `createFileRoute(...).server.handlers`; keep `/// <reference types="@tanstack/react-start" />` in `src/env.d.ts`.
- The server build inlines every dependency (`ssr.noExternal`), so the image runs `dist/` without `node_modules`; only PGlite stays external (dev only).
- Tailwind v4 needs `@source` on real workspace source paths.
- Biome runs with `--error-on-warnings`; `linter.domains` sets `react`/`test` explicitly. `biome-ignore` must be a single line directly above the code.
- Coverage: istanbul, CI fails under 80% (`pnpm coverage --min 80`; CI runs it as shards merged by `--merge-only`). Don't add exclusions to inflate it.
- knip in CI: delete unused exports/files/deps; never silence real dead code.

## Security
- Provider keys are environment secrets (`.env.example` lists them). Per-account `creds`: `secret` fields AES-GCM with `SECRETS_KEY`, `public`/`semi` plaintext. APIs return only `safeView` + `needsCredentials`. Shaping lives in `apps/web/src/lib/server/creds.ts`.
- Read-only: no private keys anywhere; on-chain accounts store addresses / xpubs.
- Decrypt only at fetch time, never log secrets (log accountId / type / code / counts).
- Logos go through `/api/logo/:kind/:id`; the client never hits third-party image CDNs.
- Requests to user-supplied destinations (the `custom` source, logos) refuse private, loopback, link-local, CGNAT and unique-local addresses after DNS resolution and on every redirect (`outbound-guard.ts`); `OUTBOUND_ALLOW_PRIVATE_HOSTS` opts hosts in.

## Git
- Issues and PRs on GitHub. Branch from `main`; never push to `main`. Squash-merge only. Commits are signed.
- Deploys: pushing to `release` deploys to Fly.io (`.github/workflows/fly.yml`); `release` only ever takes what is on `main`.
- Small commits, each passing typecheck / test / biome / build. Conventional-commit messages.
- The agent works autonomously: it commits and pushes to its work branch, opens PRs, squash-merges them into `main` and pushes `main` to `release` without asking, as long as lint, typecheck, knip, tests and build pass and CI is green. Production is still in development. It asks first only for what cannot be undone: deleting user data, rewriting history, or anything touching secrets.
- Planning drafts go in `.scratch/plans/` (gitignored).
