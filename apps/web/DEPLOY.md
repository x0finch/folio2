# Deploying Folio

Folio is one container and one Postgres. Anything that runs Docker can host it: a VPS, a home server, Fly.io, Railway.

**You need:** Docker with Compose, a domain, and a reverse proxy that terminates TLS (Caddy, nginx, Traefik, Cloudflare Tunnel). Passkeys need HTTPS on the real domain.

## First start

```sh
mkdir folio && cd folio
curl -fsSLO https://raw.githubusercontent.com/x0finch/folio2/main/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/x0finch/folio2/main/.env.example
```

Fill in `.env`:

| Key | Value |
| --- | --- |
| `POSTGRES_PASSWORD` | Any long random string (`openssl rand -hex 24`). |
| `BETTER_AUTH_URL` | The origin users open, e.g. `https://folio.example.com`. Passkeys are bound to it. |
| `BETTER_AUTH_SECRET` | `openssl rand -base64 48`. Changing it signs everyone out. |
| `SECRETS_KEY` | `openssl rand -base64 32`. Encrypts the exchange API keys users enter. **Back it up**: losing or changing it makes stored keys unreadable (users re-enter them). |

Then:

```sh
docker compose up -d
docker compose logs -f app   # "listening" means it is up
```

The app applies database migrations itself before it starts listening; catching up on missed schedules happens after, in the background. `GET /api/health` answers `{"status":"ok"}` once the database is reachable; the container's health check uses it.

Point the reverse proxy at port 3000 (or `FOLIO_PORT`) and open `BETTER_AUTH_URL`. The first account you sign up is an ordinary user; there is no admin.

## Fly.io, deployed from the `release` branch

The repository deploys itself to Fly.io: every push to `release` builds the image on Fly's builder and replaces the running machine (`.github/workflows/fly.yml`, config in `fly.toml`). It runs as **one** machine that never sleeps, because the job worker, the schedules and every user's assistant live in that process.

One-time setup, with [`flyctl`](https://fly.io/docs/flyctl/install/) logged in:

1. Create the app: `fly apps create <app>`, and set `app` in `fly.toml` to its name.
2. Create a Postgres 16+ database (Fly Managed Postgres in the same region, or any provider) and note its connection URL.
3. Set the runtime secrets on the app:

   ```sh
   fly secrets set -a <app> \
     DATABASE_URL='postgres://…' \
     BETTER_AUTH_URL=https://<app>.fly.dev \
     BETTER_AUTH_SECRET="$(openssl rand -base64 48)" \
     SECRETS_KEY="$(openssl rand -base64 32)"
   ```

   Add the optional provider keys (`COINSTATS_API_KEY`, …) the same way. Keep a copy of `SECRETS_KEY`. `CLIENT_IP_HEADER` is already set in `fly.toml`.
4. In the GitHub repository settings, an environment named `release` (the workflow deploys through it) holding the secret `FLY_API_TOKEN` (from `fly tokens create deploy -a <app>`); optionally the variable `FLY_APP_URL` for the link shown on each deploy. A repository-level secret works too. If the environment limits deployment branches, allow `release`.
5. Create the branch: `git push origin main:release`. The first deploy starts.

Afterwards, to release what is on `main`: `git push origin main:release`, or open a pull request from `main` into `release` and merge it. Protect `release` so only those two paths reach it. The app migrates the database on start; a failed health check (`/api/health`) leaves the previous machine running.

A custom domain: `fly certs add -a <app> folio.example.com`, point DNS as it says, then set `BETTER_AUTH_URL` to the new origin (passkeys are bound to it).

## Every setting

`.env.example` lists every key with a comment. Beyond the four above:

- **Data providers.** `COINSTATS_API_KEY` serves Solana, Sui and Cosmos (free at openapi.coinstats.app). EVM (Rabby) and Bitcoin (public Blockbook) need no key. Optional: `COINGECKO_API_KEY` (demo key) or `COINGECKO_PRO_API_KEY` (paid plan) to lift price rate limits, `ZERION_API_KEY` for the alternative EVM source. A source whose key is missing says so instead of failing.
- **Behind a proxy.** Set `CLIENT_IP_HEADER` to the header your proxy puts the client address in (`x-real-ip` for nginx and Caddy setups that set it, `cf-connecting-ip` behind Cloudflare), or `TRUSTED_PROXIES` to your proxy addresses when it appends to `x-forwarded-for`. Without either, sign-in rate limits are shared by all users. `TRUSTED_ORIGINS` adds more origins for password sign-in.
- **Outbound requests.** User-defined sources and logos may not reach private, loopback or link-local addresses, checked after DNS resolution and on every redirect. `OUTBOUND_ALLOW_PRIVATE_HOSTS` lists hostnames that may (a node on your own network).
- **Your own Postgres.** Drop the `db` service from the compose file and set `DATABASE_URL=postgres://…` (PostgreSQL 16 or newer). `DATABASE_POOL_MAX` caps the connections (default 10). Behind a transaction-mode pooler (PgBouncer, Supavisor's transaction port) set `DATABASE_PREPARE=false`, since prepared statements don't survive across its transactions. Every connection sets `statement_timeout` and `idle_in_transaction_session_timeout` to 60 s (migrations at start-up run without the statement limit); a pooler that rejects those start-up parameters is served without them, with a warning in the log; list both in its `ignore_startup_parameters` to get the limits back.
- **Stopping.** On SIGTERM the app stops taking requests (10 s to drain), lets a running background job finish (up to 20 s, then releases it to run again) and closes the database. It exits on its own after 35 s at most, so give it more than that before a hard kill: `stop_grace_period: 45s` in the compose file, `kill_timeout = "45s"` in `fly.toml`. An uncaught error stops it the same way and exits 1, so let your supervisor restart it (`restart: unless-stopped`).
- **Logs.** JSON lines on stdout; `LOG_LEVEL` (`info` by default), `LOG_PRETTY=true` for a terminal.

Exchange API keys are not deployment config: users enter them per account in the app, and they are stored encrypted with `SECRETS_KEY`.

The assistant needs no deployment config either. Each user adds their own Anthropic, OpenAI or OpenRouter API key in the app (stored encrypted with `SECRETS_KEY`) and picks a model; without a key it stays off and nothing runs. Once on, the server calls `api.anthropic.com`, `api.openai.com` and `openrouter.ai` with that user's key, so those hosts must be reachable. A daily token budget per user paces what the assistant does on its own; messages from the user are always answered.

Web search runs on the model's provider (Anthropic, OpenAI) with the user's key, which the provider bills per search. For OpenRouter, which has none, set `BRAVE_SEARCH_API_KEY` (the server then calls `api.search.brave.com`); without it a model on OpenRouter cannot search. Remote MCP servers a user connects are reached through the outbound rule below, like any user-supplied address.

The assistant's channels (Settings, under Channels) are optional. Email needs `RESEND_API_KEY` and `EMAIL_FROM` (an address on a domain verified with Resend); without them email is not offered, and it only ever goes to the user's own account address. Telegram needs nothing from the server for sending: each user brings a bot token from @BotFather. For what users write to their bot to reach the assistant, set `PUBLIC_URL` to the https address Telegram can call (the app registers `/api/assistant-telegram/…` with Telegram); without it Telegram is send only. A user's webhook needs nothing, and follows the outbound rule above. The server must reach `api.telegram.org` and `api.resend.com`.

The assistant can also wait to be called by outside services (an alert, a monitor): it hands the user an address under `/api/assistant-inbox/…`, which needs `PUBLIC_URL` too. Without it the assistant can still watch sources it reads itself.

## Upgrades

```sh
docker compose pull && docker compose up -d
```

Pin a version with `FOLIO_VERSION=v1.2.0` in `.env`; the default `latest` follows the newest release. Migrations run on start; there is no downgrade path, so back up first when it matters.

## Backups

The data is the Postgres volume. A dump is enough to restore everything except `SECRETS_KEY`, which lives only in `.env`:

```sh
docker compose exec -T db pg_dump -U folio -Fc folio > folio-$(date +%F).dump
# restore into an empty database:
docker compose exec -T db pg_restore -U folio -d folio --clean --if-exists < folio-2026-12-01.dump
```

Run the dump from cron or your host's scheduler. Users can also download their own data under Settings, Data.

## Moving from the Cloudflare build

Earlier versions ran on Cloudflare Workers with D1. The supported way across is the app's own export and import, per user:

1. On the old deployment: Settings, Data, **Export**. The file holds accounts, history, manual entries, tags and settings. It never holds exchange API keys.
2. Start the new deployment, sign up (a new account; passwords and passkeys do not move), then Settings, Data, **Import** the file.
3. Re-enter the API keys of exchange accounts; they show as needing credentials until then.
4. Point the domain at the new deployment. Keep the Worker until you have checked the data, then delete it.

## Development

```sh
pnpm install
pnpm dev   # http://localhost:3000
```

`pnpm dev` reads `.env` at the repository root. `DATABASE_URL=pglite://.data/dev` runs an in-process Postgres in that folder, so no server is needed; `pglite://memory` starts empty every time. PGlite is refused when `NODE_ENV=production`.

`pnpm --filter @folio/web build && pnpm --filter @folio/web start` runs the production server locally; `docker compose up --build` builds the image from this checkout.

Releases: push a `v*` tag, or run the Release workflow with a version. It builds the image and pushes it to `ghcr.io/x0finch/folio2` as that version and `latest`.
