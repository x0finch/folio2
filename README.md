# Folio

A self-hosted crypto portfolio tracker: on-chain wallets, Bitcoin, CEX, perp DEX and manual assets in one dashboard.

Folio pulls balances **read-only** from every source you use, normalizes them through a per-user token layer into USD, and shows one portfolio — holdings, 24h gain, allocation, net-worth history and per-asset drill-down — in the currency of your choice (fiat or BTC/ETH). It runs on your own server: one container and one Postgres.

## Features

- **Sources** — EVM chains (Rabby by default, Zerion optional), Solana / Sui / Cosmos (CoinStats), Bitcoin (addresses and xpub/ypub/zpub via Trezor Blockbook), CEX (Binance, OKX, Bybit), perp DEX (Hyperliquid), and manual holdings.
- **Pricing** — CoinGecko market prices; the same token across chains and venues aggregates into one holding.
- **Multi-currency** — about 10 fiat currencies or BTC/ETH; USD is the base, conversion happens only for display.
- **Analysis** — allocation, 24h gain, net-worth history, portfolios and tags.
- **Read-only and private** — no private keys, no signing; per-account secrets are AES-GCM encrypted at rest.

## Stack

TanStack Start + Vite on Node · Postgres + Drizzle · better-auth · Effect · Docker · pnpm workspace · TypeScript · Vitest · Biome.

## Setup

To run it: [apps/web/DEPLOY.md](apps/web/DEPLOY.md) (`docker compose up -d` with a filled-in `.env`).

To work on it: Node 22, `pnpm@10`.

```bash
pnpm install
cp .env.example .env   # fill in the required keys; DATABASE_URL=pglite://.data/dev needs no Postgres server
pnpm dev               # → http://localhost:3000; migrations apply on start
```

`.env.example` documents every key.

## Common commands

| Command | What it does |
|---|---|
| `pnpm dev` | Dev server on port 3000 |
| `pnpm test` | All package and app tests |
| `pnpm typecheck` | `tsc --noEmit` in every package |
| `pnpm lint` / `pnpm lint:fix` | Biome check / write |
| `pnpm knip` | Unused files, exports and dependencies |
| `pnpm coverage` | Repo-wide istanbul coverage (CI requires ≥ 80%) |
| `pnpm build` | Production build |
| `pnpm --filter @folio/web start` | Run the production build (`node server.mjs`) |
| `pnpm --filter @folio/db db:generate` | Generate a migration after a schema change |
| `pnpm --filter @folio/web test:e2e` | Playwright end-to-end tests |

## Docs

- [apps/web/DEPLOY.md](apps/web/DEPLOY.md) — running Folio with Docker, upgrades, backups, moving from the Cloudflare build.
- [docs/roadmap.md](docs/roadmap.md) — forward scope.
- [CLAUDE.md](CLAUDE.md) — engineering conventions.

Folio is read-only by design and never holds private keys.

## License

No license yet; all rights reserved by default.
