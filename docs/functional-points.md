# Folio functional points

Derived from the product (routes, components, server fns, API routes, jobs, schedules, connectors,
upstreams, CLAUDE.md promises), **not** from the tests. Each row is one observable promise that can
break on its own. `?` in the id column = inferred, not confirmed from code.

Impact: **H** wrong money / data loss / secret leak / cannot sign in or sync; **M** feature unusable
but obvious; **L** cosmetic or rare.
Layer (cheapest honest one, per `.claude/skills/testing/SKILL.md`): `unit` (pure logic, golden
fixtures), `handler` (case in the resource's `*.cases.ts`, real DB on PGlite), `scenario`
(`apps/web/tests/server/scenarios.test.ts`, cross-handler flow), `component` (`*.test.tsx`, jsdom),
`e2e` (Playwright, real browser + built server), `real-PG` (`@folio/db` test on a real server).

Path prefixes: `srv/` = `apps/web/src/lib/server/` · `rt/` = `apps/web/src/routes/` ·
`cmp/` = `apps/web/src/components/` · `core/` = `apps/web/src/lib/core/` · `q/` =
`apps/web/src/lib/queries/` · `hk/` = `apps/web/src/lib/hooks/` · `pkg/` = `packages/` ·
`up/` = `packages/upstreams/entry/src/` · `cn/` = `packages/connectors/entry/src/connectors/`.

---

## 1. Sign-in & lock (24)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| auth.signup.creates-and-signs-in | Signing up with email + password (no email verification) creates the user, signs them in and lands on Overview. | H | `rt/-login/index.tsx`, `srv/session/auth.ts` (better-auth `emailAndPassword`) | e2e |
| auth.signup.default-name | Sign-up with a blank name stores a name derived from the email. | L | `rt/-login/derive-default-name.ts` | unit |
| auth.signin.ok | Correct email + password signs in and navigates to `/`. | H | `rt/-login/index.tsx`, `routes/api/auth/$.ts` | e2e |
| auth.signin.wrong-password | A wrong password shows a readable error, keeps the form, creates no session, and the busy state clears. | H | `rt/-login/index.tsx` `submitEmailAuth` | component |
| auth.signin.autofill-once | Browser-autofilled credentials auto-submit exactly once (a wrong autofilled password does not loop). | M | `rt/-login/index.tsx` autofill effect | component |
| auth.passkey.signin | "Sign in with passkey" and conditional (autofill) passkey sign-in sign the user in; a cancelled ceremony shows no error loop. | H | `rt/-login/index.tsx` `onPasskey`, `srv/session/auth.ts` passkey plugin | e2e |
| auth.passkey.rp-from-base-url | Passkeys are bound to the host of `BETTER_AUTH_URL` (rpID = hostname, origin = full origin) and every ceremony requires user verification. | M | `srv/session/passkey-rp.ts`, `srv/session/auth.ts` | unit |
| auth.passkey.prompt | After email sign-in on a passkey-capable device with zero passkeys, an "add passkey" prompt appears; "Don't ask again" persists per device; a failed add still goes home. | L | `rt/-login/passkey-prompt.ts`, `rt/-login/index.tsx` | component |
| auth.guard.redirect | Opening any authed page without a session redirects to `/login` and forgets the persisted query cache. | H | `rt/_authed.tsx` `beforeLoad`, `q/persist.ts` `forgetQueryCache` | e2e |
| auth.server-fn.401 | Every server fn except `getSession` refuses a request without a session (no data returned, no write). | H | `srv/session/require-auth.ts`, every `srv/*/index.ts` | handler |
| auth.api-routes.401 | `/api/sync`, `/api/export`, `/api/import` answer 401 without a session and do nothing. | H | `routes/api/{sync,export,import}.ts`, `srv/session/route-auth.ts` | handler |
| auth.session.lifetime ? | A session lasts 7 days and is renewed daily; a session revoked elsewhere stays usable here for at most 5 min (cookie cache). | M | `srv/session/auth.ts` | handler |
| auth.rate-limit.per-client ? | Behind a proxy with `CLIENT_IP_HEADER` / `TRUSTED_PROXIES`, sign-in rate limits are per client, not shared by everyone. | M | `srv/session/auth.ts` `advanced.ipAddress` | handler |
| auth.signout.clears-everything | Sign-out (after confirm) ends the session, clears the IndexedDB cache, lock flag and last-active, and other open tabs stop writing the cache. | H | `rt/_authed/-settings/user-card.tsx`, `q/persist.ts`, `hk/use-idle-lock.ts` `clearIdleLockState` | component |
| auth.signout.failure | A failed sign-out shows "Couldn't sign out" and leaves the user signed in. | L | `rt/_authed/-settings/user-card.tsx` | component |
| lock.idle.locks | With auto-lock on, after the chosen idle time (1/5/15/30 min) the app locks: page content unmounts and in-memory queries are dropped. | H | `hk/use-idle-lock.ts`, `hk/idle-lock.ts`, `cmp/lock-screen.tsx`, `q/persist.ts` `lockQueryCache` | component |
| lock.idle.background-tab | A tab returning from background (visibility/pageshow/focus) past the timeout is locked even if its timers were throttled. | H | `hk/use-idle-lock.ts` | component |
| lock.reload-cannot-bypass | Reloading or opening the app in a new tab while locked stays locked; locking propagates to other tabs, unlocking does not. | H | `hk/use-idle-lock.ts` `readLockFlag` | e2e |
| lock.unlock-passkey-only | The lock screen unlocks only with a passkey (no password); a failed verify shows "Couldn't verify — try again" and stays locked; sign-out is offered. | H | `cmp/lock-screen.tsx` | e2e |
| lock.no-restore-while-locked | While locked, the persisted query cache is not restored and the on-disk copy is deleted. | H | `q/persist.ts` `start(..., {locked})`, `rt/_authed.tsx` | unit |
| lock.enable-registers-passkey | Turning auto-lock on verifies/registers this device's passkey; no biometrics or a failed registration shows a message and leaves it off. | M | `rt/_authed/-settings/passkey/auto-lock-card.tsx`, `register-passkey.ts` | component |
| lock.clock-backwards | A clock that went backwards never triggers a lock. | L | `hk/idle-lock.ts` `shouldLock` | unit |
| passkey.manage | Settings lists passkeys (marks "This device", kind), renames and removes one after confirm; a removed passkey can no longer sign in. | M | `rt/_authed/-settings/passkey/index.tsx`, `passkey.ts` | e2e |
| passkey.add | "Add passkey" registers one and it appears in the list; a stale session asks to sign in again first. | M | `rt/_authed/-settings/passkey/register-passkey.ts` | e2e |

## 2. Accounts (38)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| accounts.add.shape-validated | Creating an account validates each field (EVM `0x`+40 hex; BTC address or xpub/ypub/zpub; non-empty for Solana/Sui/Cosmos/CEX); a bad field is named in the error and nothing is stored. | H | `srv/connectors/registry.ts` `validate`, `cn/*` creds | handler |
| accounts.add.liveness-wrong-creds | Credentials the provider rejects give "could not verify them — please check them and try again" and store nothing. | H | `srv/connectors/registry.ts` (`provider.validateAccount`), `srv/accounts/create.ts` | handler |
| accounts.add.liveness-upstream-down | If the provider is unreachable during the check, it is retried once (≤1.5 s wait) and then fails with an upstream error (not "wrong credentials"); nothing stored. | M | `srv/connectors/registry.ts` `validateRetryPolicy` | handler |
| accounts.add.liveness-long-retry-after | A Retry-After longer than 1.5 s fails the form immediately instead of hanging. | L | `srv/connectors/registry.ts` | handler |
| accounts.add.secret-sealed | Exchange secret and passphrase are stored AES-GCM encrypted with `SECRETS_KEY`; the API key (semi) and addresses are stored plaintext. | H | `srv/accounts/create.ts` `raw2sealed`, `srv/creds.ts` `sealCreds` | handler |
| accounts.add.blank-fields | Blank optional fields are stored as absent; a blank required field fails validation. | M | `srv/accounts/create.ts` `createAccountFor` | handler |
| accounts.add.into-portfolio | A new account joins the chosen portfolio, or the default when none is given. | H | `pkg/db/src/domains/accounts.ts` `create` | handler |
| accounts.add.foreign-portfolio | Creating into a portfolio id that is not the user's fails NotFound and stores no account. | H | `pkg/db/src/domains/accounts.ts`, `ownership.ts` | handler |
| accounts.add.unknown-connector | An unknown connector id is refused as invalid input. | L | `srv/connectors/registry.ts` | handler |
| accounts.add.custom-needs | For the custom source, a config that needs a key or address refuses creation without it ("required by this config"); a config the upstream refuses shows our own reason. | M | `cn/custom.ts` `needs`, `srv/connectors/registry.ts` | handler |
| accounts.add.first-sync | After adding a non-manual account the client queues its sync, waits for it, and the account's holdings appear without a manual refresh. | H | `rt/_authed/-accounts/add-account-modal.tsx`, `q/account-sync.ts` `syncAccountAndWait` | scenario |
| accounts.add.first-sync-placeholder | During the first 10 min of a new account without any snapshot, Overview shows "Syncing…" instead of $0; an account that keeps failing stops showing it after that. | M | `core/portfolio.ts` `isFirstSyncPending`, `rt/_authed/-home/index.tsx` | unit |
| accounts.add.grid | The add-account grid offers on-chain, exchange, perp-DEX and manual connectors with proxied logos; the custom source is not offered. | L | `srv/connectors/read.ts`, `cmp/connector-grid.tsx`, `rt/_authed/-accounts/add-account-modal.tsx` | component |
| accounts.list.safe-view | The account list returns public creds as stored, semi creds masked, secret creds never, plus `needsCredentials` / `missingCreds`. | H | `srv/accounts/list.ts`, `srv/creds.ts` `safeView` | handler |
| accounts.list.unreadable-creds | An account whose stored creds are corrupt lists as "needs credentials" instead of breaking the page. | M | `srv/accounts/list.ts`, `srv/creds.ts` `readStoredCreds` | handler |
| accounts.list.portfolio-scoped | The list shows only the selected portfolio's accounts (archived ones in an "Archived (n)" section); an unknown portfolio id shows the default's. | H | `srv/accounts/list.ts`, `srv/portfolio/scope.ts` | handler |
| accounts.list.share-of-total | Each active row shows its live value and % of total; archived accounts are excluded from the denominator; active rows sort by value. | M | `rt/_authed/-accounts/list-rows.ts` | unit |
| accounts.list.status | Each row shows one status in priority order: missing credentials > never synced > stale (> 3 days) > "Synced <when>". | M | `core/sync-status.ts` `accountSyncStatus` | unit |
| accounts.list.focus | `?focus=<accountId>` (from the sync panel) scrolls to that row once and then drops the param. | L | `rt/_authed/-accounts/index.tsx` | component |
| accounts.creds.replace | Re-entering creds replaces the given fields after a liveness check; a secret not re-entered is kept; a blank optional field is cleared; a blank required field means unchanged. | H | `srv/accounts/credentials.ts` | handler |
| accounts.creds.replace-rejected | New creds that fail validation/liveness leave the stored creds exactly as they were. | H | `srv/accounts/credentials.ts` | handler |
| accounts.creds.not-yours | Replacing creds on a missing or foreign account id fails NotFound and writes nothing. | H | `srv/accounts/credentials.ts` | handler |
| accounts.creds.custom-key-follows-host | For the custom source, changing the host or the key's placement (header ↔ query) drops the stored key instead of sending it to the new destination. | H | `cn/custom.ts` `keepsSecrets`, `srv/creds.ts` `carryOverCreds` | handler |
| accounts.creds.undecryptable | If stored secrets can't be decrypted (e.g. rotated `SECRETS_KEY`), the user is told to enter them all again; nothing is half-saved. | M | `srv/accounts/credentials.ts` | handler |
| accounts.creds.imported-hint | An imported account awaiting creds shows "Click to add credentials" with the recorded masked hint; entering a different key shows the mismatch warning but still saves. | M | `cmp/credential-form.tsx`, `srv/creds.ts` `SEMI_PREFIX` | component |
| accounts.creds.saved-then-syncs ? | After creds are saved the UI says "Saved, syncing…" and a sync of that account starts. | M | `cmp/credential-form.tsx` | component |
| accounts.rename | Renaming changes the label everywhere (list, holdings sources, sync panel for new rounds); a blank label is refused; a foreign id changes nothing. | M | `srv/accounts/rename.ts` | handler |
| accounts.archive.out-of-totals | Archiving removes the account from the total, holdings, 24h gain, sync rounds and pin targets, while it stays listed under Archived with "Sealed <date>". | H | `srv/accounts/archive.ts`, `core/accounts-in-view.ts` | scenario |
| accounts.archive.chart-keeps-past | After archiving, past chart points still include the account and the curve has no artificial drop at the right edge. | M | `core/history.ts` (ArchivedAt), `srv/portfolio/get-history.ts` | unit |
| accounts.archive.manual-seal | Archiving a manual account writes one snapshot with its ledger value at that moment, so its frozen value is shown afterwards; an empty manual account writes none. | H | `srv/manual/store.ts` `sealManualAccount` | handler |
| accounts.archive.idempotent | Archiving an already-archived account does not move its seal date or write a second seal. | L | `srv/accounts/archive.ts` | handler |
| accounts.archive.drops-pins | Archiving deletes home pins that target the account; unarchiving does not bring them back. | M | `srv/accounts/archive.ts` | handler |
| accounts.unarchive | Unarchiving returns the account to totals and to sync rounds. | M | `srv/accounts/archive.ts` | handler |
| accounts.remove | Deleting (after confirm) removes the account with its snapshots, manual activities, memberships and tag links; a missing/foreign id is a silent no-op. | H | `srv/accounts/remove.ts`, `pkg/db/src/domains/accounts.ts` | handler |
| accounts.history.synced | An account's value chart for 7d / 30d / 1y / all reads hourly points (≤7d), daily totals (30d) or min-max sampled points (1y/all, spikes kept). | M | `srv/accounts/history.ts` | handler |
| accounts.history.manual | A manual account's chart is computed from its ledger and ends at a live point; an archived manual account has no live point. | M | `srv/accounts/history.ts`, `srv/manual/store.ts` | handler |
| accounts.detail.holdings | The account drawer lists that account's holdings repriced live (active) or at frozen snapshot values (archived), with DeFi/perp sections. | M | `rt/_authed/-accounts/account-detail-sheet.tsx`, `core/portfolio.ts` `accountRowsFromRaw` | unit |
| accounts.notes.shown | An account's latest note (e.g. "Wallets not synced: Earn") is visible on the account. | M | `cmp/notes/*`, `srv/sync/deps.ts` (note passthrough) | component |

## 3. Sync & background (28)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| sync.manual.round-all | "Sync now" opens a round for the selected portfolio containing every active, non-manual account (fresh ones included) and returns its state at once. | H | `routes/api/sync.ts`, `srv/sync/round-start.ts` `startSyncRound`, `hk/use-sync-round.ts` | handler |
| sync.manual.no-duplicate-round | A second "Sync now" while a round runs returns the running round; accounts not yet in it are added, nothing runs twice. | M | `srv/sync/round-start.ts` `claimPortfolio` | handler |
| sync.round-has-job | A round is never stored without the job that runs it (same transaction), and the worker is woken after commit. | H | `pkg/db/src/domains/sync-rounds.ts` `open`/`enlist`, `srv/sync/round-start.ts` | real-PG |
| sync.auto.stale-only | Opening Overview with data older than 1 h starts one silent auto round per portfolio per mount; accounts with fresh data are entered as skipped and not fetched. | M | `hk/use-sync-round.ts`, `srv/sync/round-policy.ts` `skipFresh`, `core/sync-status.ts` | handler |
| sync.auto.planning-fallback | If deciding which accounts are fresh fails, the auto round runs every account. | L | `srv/sync/round-start.ts` | handler |
| sync.round.progress-view | Polling a round shows `settled / total`, the account now syncing, synced / failed (label + upstream message) / need-keys / skipped counts. | M | `srv/sync/get-round.ts`, `srv/sync/status.ts` `syncRoundView` | unit |
| sync.round.never | A portfolio that never had a round reads `null` ("never synced"), distinct from a round that just started; a foreign portfolio id also reads `null`. | L | `srv/sync/get-round.ts` | handler |
| sync.round.interrupted | A round past its TTL without finishing reads "stopped partway — sync again", and a new round can then open. | M | `srv/sync/status.ts`, `pkg/db/.../sync-rounds.ts` | unit |
| sync.round.vanished | Accounts archived or deleted mid-round settle as skipped and are dropped from N once the round is done. | L | `srv/sync/round-job.ts` `syncAccounts`, `status.ts` | handler |
| sync.account.single | Syncing one account queues it (joining the live round, re-running it even if already settled there) and the client sees that account's own result. | M | `srv/sync/run.ts`, `srv/sync/round-start.ts` `startAccountRound` | handler |
| sync.account.known-skips | Syncing a manual account answers "manual", an archived one "skipped", one missing creds "missing credentials" — immediately, with nothing queued. | M | `srv/sync/run.ts` | handler |
| sync.account.not-yours | Syncing a missing or foreign account id fails NotFound. | H | `srv/sync/run.ts` | handler |
| sync.success.snapshot | A successful account sync stores one snapshot whose balances carry amount, USD value, kind, platform, token id and self price, and whose total equals the sum of the (revalued) rows. | H | `pkg/sync/src/account.ts` `finish`, `srv/sync/deps.ts` | scenario |
| sync.snapshot.same-hour | Two syncs of one account within the same hour leave one snapshot for that hour (the later one). | M | `pkg/db/src/domains/snapshots.ts` `write({collapseSameHour})` | real-PG |
| sync.failure.isolated | One account failing does not stop the others; it settles "failed" with the upstream's message. | H | `pkg/sync/src/account.ts`, `srv/sync/round-job.ts` | handler |
| sync.failure.keeps-last | A failed sync writes no snapshot, so the last good values keep showing. | H | `pkg/sync/src/account.ts` | scenario |
| sync.retry.transient | Rate-limit / timeout / 5xx failures are retried (3 attempts total) honouring Retry-After capped at 5 s; auth, refused and parse failures are not retried. | M | `pkg/sync/src/retry.ts` | unit |
| sync.timeout | A provider call longer than 20 s counts as unreachable and is retried. | M | `pkg/sync/src/retry.ts` `once` | unit |
| sync.needs-keys | An account missing creds settles "needs keys", counted neither as synced nor failed. | M | `pkg/sync/src/account.ts`, `srv/sync/round-policy.ts` `outcomeOf` | handler |
| sync.degrade.mint | If token recognition fails, the snapshot is still written (without token ids). | M | `pkg/sync/src/account.ts` `bestEffort` | unit |
| sync.degrade.revalue | If revaluation fails, provider values are kept and the total is the provider's total. | M | `pkg/sync/src/account.ts` | unit |
| sync.round.follow-ups | When a round finishes, the user's prices / daily-prices / fx / platforms / defi-logos jobs are queued in the same transaction. | M | `srv/sync/round-job.ts` `finishRound`, `srv/jobs/user-jobs.ts` | handler |
| sync.round.batched | A round with more accounts than fit one run continues in a follow-up run of the same job until none are pending. | L | `srv/sync/round-job.ts` `runRound` | handler |
| sync.round.give-up | When the round's job fails its last attempt, every still-pending account is recorded failed, the round closes and follow-ups are queued. | M | `srv/sync/round-job.ts` `giveUpRound` | handler |
| sync.round.stale-job | A job for a round that has since been replaced does nothing. | L | `srv/sync/round-job.ts` | handler |
| sync.sweep.hourly | At :30 every hour each user gets one round per portfolio (every syncable account in exactly one); a user with nothing to sync still gets follow-up jobs; one user's failure does not block others. | H | `srv/schedules/list.ts` `sweepAllUsers`, `srv/sync/round-start.ts` `fanOutAllUsers` | handler |
| sync.notes.prune | Daily, notes older than 7 days are pruned from snapshots, but each account's latest note is kept. | L | `srv/sync/note-retention.ts`, `pkg/db/.../snapshots.ts` `pruneNotes` | handler |
| sync.pill.freshness | The header pill turns yellow when the newest data is over 26 h old ("24h change has lost its baseline") or an account needs attention (missing creds, never synced, stale), oldest first. | M | `core/sync-status.ts` `summarizeSync`, `cmp/sync-status.tsx`, `rt/_authed/-home/header-sync.tsx` | unit |

## 4. Sources: connectors & upstreams (19)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| src.evm.rabby | An EVM address syncs through Rabby (no key) across all chains: spot tokens per chain plus DeFi positions with their protocol. | H | `cn/evm/index.ts`, `up/balance/rabby/*` | unit |
| src.evm.zerion ? | Zerion is a fallback EVM provider needing `ZERION_API_KEY`; without the key it fails `auth` before any request. | L | `up/balance/zerion/*` | unit |
| src.coinstats | Solana / Sui / Cosmos addresses sync through CoinStats with `COINSTATS_API_KEY`. | H | `cn/{solana,sui,cosmos}.ts`, `up/balance/coinstats/*` | unit |
| src.bitcoin.address | A BTC address syncs its confirmed balance from Blockbook and is valued at market price. | H | `cn/bitcoin/*`, `up/balance/blockbook/*` | unit |
| src.bitcoin.xpub | An xpub/ypub/zpub (with chosen script type Legacy / Nested / Native / Taproot) sums all derived addresses; an unparseable extended key is a credentials failure, not an upstream one. | H | `pkg/clients/bitcoin-derive`, `up/balance/blockbook/upstream.ts` | unit |
| src.binance.buckets | A Binance key reports Spot, USDⓈ-M futures, COIN-M futures, Funding and Earn (flexible + locked); verification needs only Spot permission. | H | `up/balance/binance/*` | unit |
| src.binance.ticker-required | If any price-dependent bucket succeeded but the price ticker failed, the account sync fails rather than writing a futures-only snapshot. | H | `up/balance/binance/upstream.ts` | unit |
| src.cex.partial-permission | A CEX bucket failing for permission or shape is dropped, the rest is stored, and the account gets a note naming the missing wallets. | H | `up/runtime/buckets.ts` `bestEffortVerdict`, `failedBucketsNote` | unit |
| src.cex.transient-fails-whole | Any transient bucket failure (rate limit / timeout / 5xx) fails the whole account so a partial snapshot never overwrites real holdings. | H | `up/runtime/buckets.ts` | unit |
| src.cex.all-failed | If every bucket fails the sync fails; an empty snapshot never wipes the account. | H | `up/runtime/buckets.ts` | unit |
| src.okx | OKX needs key + secret + passphrase and reports spot balances. | H | `cn/okx.ts`, `up/balance/okx/*` | unit |
| src.bybit | Bybit key + secret reports balances. | H | `cn/bybit.ts`, `up/balance/bybit/*` | unit |
| src.hyperliquid | Hyperliquid reports perp equity and positions (size, entry, liq. price, margin); a never-traded address is valid and empty. | H | `cn/hyperliquid.ts`, `up/balance/hyperliquid/*` | unit |
| src.custom | The custom source fetches from a user-described JSON API (host/path/query/auth/pagination/rows/fields), valued mark-to-market. | M | `cn/custom.ts`, `up/balance/custom/*` | unit |
| src.errors.tiers | Every upstream reports failures only as auth / rate-limit / blocked / unavailable / refused / parse; a changed response shape is a parse error, never garbage rows. | M | `pkg/upstreams/basic/src/errors.ts`, `up/runtime/http.ts` | unit |
| src.deployment-key-missing | An upstream whose deployment key is missing fails `auth` before making any request. | H | `up/runtime/define.ts` | unit |
| src.rate-budget-shared | Rate budgets for a deployment key / egress IP are shared across all users and requests of the process. | M | `up/runtime/ratelimit.ts` | unit |
| src.stale-reference-cache | Near-static upstream lists (e.g. chain ids) fall back to the last value when a refresh fails. | L | `up/runtime/stale-cache.ts` | unit |
| src.platform-from-provider | A balance's platform (chain/venue) comes from the provider and connector, never parsed from the token ref. | M | `pkg/sync/src/platform.ts` `platformOf` | unit |

## 5. Portfolio views & money maths (32)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| view.total.sum | Total value = Σ each active account's live total in the selected portfolio; archived accounts and other portfolios are excluded. | H | `core/portfolio.ts` `buildOverview`, `deriveLiveAccountTotals`; `q/portfolio-overview-compose.ts` | scenario |
| view.total.live-reprice | A stored balance is repriced on read: mark-to-market rows at the current market price; others by valuation mode (self-first: snapshot self price; source-first: market price); no price → frozen USD value. | H | `core/portfolio.ts` `liveValue`, `pkg/oracle/basic` `valuate` | unit |
| view.total.matches-chart | The hero total equals the chart's live (last) point. | M | `core/portfolio.ts` `deriveLiveAccountTotals` | unit |
| view.holdings.merge-by-token-id | The same token across chains, venues and accounts appears as one holding (amounts and values summed) keyed by token id; same symbol with different token ids stays separate; rows without a token id never merge. | H | `core/portfolio.ts` `buildCanonicalHoldings` | unit |
| view.holdings.spot-only | Holdings aggregate spot (fungible) balances only; DeFi and perp stay per-account sections; perp equity never becomes a holding. | H | `core/portfolio.ts`, `core/balance-kind.ts` | unit |
| view.holdings.zero | A holding whose total is exactly 0 is hidden; a negative one is shown. | M | `core/portfolio.ts` `buildCanonicalHoldings` | unit |
| view.holdings.order | Holdings are sorted by value, largest first. | L | `core/portfolio.ts` | unit |
| view.holdings.dust | Holdings under $1 fold into "N small holdings" (only when the list is long enough). | L | `rt/_authed/-home/holdings/tokens/index.tsx` | component |
| view.holdings.sources | A token's drawer lists where it is held, grouped by platform (chain/venue, with account counts) and by account, values summing to the holding. | M | `rt/_authed/-home/holdings/tokens/source-groups.ts`, `token-sheet.tsx` | unit |
| view.holdings.token-history | A token's drawer charts its spot value over time across the portfolio's accounts. | M | `srv/holdings/history.ts`, `core/portfolio.ts` `tokenValueHistoryFromRaw` | handler |
| view.gain24h.portfolio | 24h gain = live total now − total from each account's snapshot 24 h ago (latest in [now−7d, now−24h]); % is relative to the start value; deposits count as gain. | H | `core/portfolio.ts` `endpointGain`, `srv/portfolio/snapshots.ts` (`after`) | scenario |
| view.gain24h.no-baseline | Accounts with no snapshot in that window are left out of both sides of the gain; if none has one the gain shows "—", never $0. | H | `core/portfolio.ts` `buildOverview` | unit |
| view.gain24h.non-positive-start | A start value ≤ 0 shows the gain amount with no percentage. | M | `core/portfolio.ts` `endpointGain` | unit |
| view.gain24h.per-holding | Each holding's 24h gain compares spot value of that token id now vs 24 h ago; tokens sold out since appear as zero-value rows so row gains sum to the total. | H | `core/portfolio.ts` `buildOverview` | unit |
| view.gain24h.defi | Each account's DeFi protocol group shows its own 24h gain; with no baseline it shows "—". | M | `core/portfolio.ts`, `core/account-view.ts` `mergeDefiGroups` | unit |
| view.gain24h.account | Each account row shows its own 24h gain with the same rules; archived accounts show none. | M | `core/portfolio.ts` `attachAccountHoldingGains` | unit |
| view.gain24h.manual | A manual account's 24h start value comes from its ledger at now−24h (historical price); a manual account younger than 24 h has no baseline. | H | `srv/manual/store.ts` `injectManualPrevSnapshots` | handler |
| view.hero.metrics | The hero's "Top today" / "Worst today" are the holdings with the largest / smallest 24h gain amount; "Stablecoin" share = (fiat + listed stablecoins) / total, hidden when total ≤ 0. | M | `rt/_authed/-home/hero/hero-stats.ts` | unit |
| view.allocation | Insights allocation by token / chain / account shows the top 4 slices plus "Others", drops non-positive slices, and slices sum to the holdings subtotal. | M | `rt/_authed/-insights/allocation.ts`, `allocation-pie.tsx` | unit |
| view.history.portfolio | The net-worth chart (7d/30d/1y/all) at time T = Σ each in-portfolio account's latest snapshot at or before T, plus manual accounts' ledger curve, ending at the live total. | H | `srv/portfolio/get-history.ts`, `core/history.ts` `buildPortfolioHistory` | handler |
| view.history.resolution | ≤7d uses hourly points, 30d daily, 1y/all min-max sampled; spikes survive, the first and the live last point are always kept (no fake dip). | M | `core/history-range.ts`, `core/history.ts`, `pkg/db/.../history-minmax.ts` | unit |
| view.history.moved-account | Moving an account to another portfolio moves its whole past curve with it. | M | `core/accounts-in-view.ts` `accountIdsInView`, `srv/portfolio/get-history.ts` | handler |
| view.history.too-few-points | With fewer than two points the chart says "The trend will appear once it's ready". | L | `rt/_authed/-home/hero/trend-panel.tsx`, `rt/_authed/-insights/portfolio-chart.tsx` | component |
| view.defi.sections | DeFi positions show per account per protocol with value; unknown protocol falls under a fallback group. | M | `core/account-view.ts` `toAccountSections`, `rt/_authed/-home/holdings/defi/index.tsx` | unit |
| view.perp.positions | Perp positions show size, entry, mark, uPnL (and % of entry notional), liq. price, margin usage; an equity-only perp account is still shown. | H | `rt/_authed/-home/holdings/perp/*`, `core/account-view.ts` | unit |
| view.perp.liq-risk | The liquidation ring is safe / warn / danger by direction-aware distance from mark to liq.; a position past liquidation reads danger; missing data shows no ring. | H | `rt/_authed/-home/holdings/perp/liq-risk.ts` | unit |
| view.tabs.kind | Overview always has a Tokens tab; Perps and DeFi tabs appear only when the portfolio has them. | L | `rt/_authed/-home/home-tabs.ts` | unit |
| view.empty | A portfolio with no accounts shows "No accounts yet. Add one"; accounts without a snapshot show "No snapshot yet". | M | `rt/_authed/-home/index.tsx` | component |
| view.snapshots.server-scope | The snapshots read returns only accounts of the selected portfolio (filtered on the server), synthesising manual accounts at `at`. | H | `srv/portfolio/snapshots.ts` | handler |
| view.snapshots.clock-skew | A live read includes a snapshot slightly in the future (server clock ahead). | L | `srv/portfolio/snapshots.ts` | handler |
| view.shell.stalled | When the server can't be reached the shell says "Can't reach the server. Retrying…" and recovers on its own. | M | `rt/_authed.tsx` `StalledShell` | component |
| view.section-error | A section that fails to load shows "Couldn't load this." without breaking the rest of the page. | L | `cmp/query-boundary.tsx` | component |

## 6. Manual ledger (25)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| manual.create | Creating a manual account with label + token + amount + unit price stores one "set" activity dated now (price stored only if > 0) and the account is valued amount × price. | H | `srv/accounts/create.ts`, `srv/manual/store.ts` `createManualAccount` | handler |
| manual.create.no-token | A manual account with no token is refused. | L | `srv/manual/store.ts` | handler |
| manual.create.refill | Creating a manual account queues a daily-prices backfill for its token so its history needn't wait an hour. | M | `srv/accounts/create.ts` `handleCreateAccountAndRefill`, `srv/prices/daily.ts` | handler |
| manual.token.picked-identity | A token picked from the catalogue keeps its market identity (it merges with the same token from wallets/exchanges and is market-priced). | H | `srv/manual/store.ts` `mintHolding` | handler |
| manual.token.typed-custom | A typed (not picked) symbol becomes a custom token that never matches a known token. | H | `srv/manual/store.ts` `manualTokenRef` | handler |
| manual.token.forged-ticket | A picker ticket under a namer we do not issue is treated as typed (custom), not trusted. | H | `srv/manual/store.ts`, `pkg/oracle/basic` `tokenTicket.decode` | handler |
| manual.token.fiat | A fiat cash holding (EUR, JPY, …) is valued at the live FX rate and counts toward stablecoin share; re-picking it in the drawer keeps it fiat. | H | `srv/manual/store.ts` `manualFiatRefs`, `loadManualAccountDetail` | handler |
| manual.fold.order | A holding's amount = its activities folded by date, then creation order: Increase adds, Reduce subtracts, Adjust (set) resets. | H | `core/manual.ts` `deriveAmount`, `inFoldOrder` | unit |
| manual.fold.clamp | A Reduce larger than the amount held clamps that step to 0 (hold 1, sell 2 → 0, buy 1 → 1); holdings never go negative. | H | `core/manual.ts` `foldStep` | unit |
| manual.fold.float | Selling exactly what is held leaves exactly 0 despite float error (no ghost holding, no false oversell). | M | `core/manual.ts` tolerance | unit |
| manual.batch.oversell-rejects | Adding activities where any Reduce exceeds what was held at its date rejects the whole batch, names the token, and stores nothing. | H | `srv/manual-activities/create.ts`, `srv/manual/batch.ts`, `store.ts` `addManualActivities` | handler |
| manual.batch.same-token | Several drafts for the same token in one batch land on one holding. | M | `srv/manual/batch.ts` `planManualBatch` | handler |
| manual.edit.applies | Editing an activity's type / amount / price / fee / date / memo is stored and the account value, history and 24h gain follow. | H | `srv/manual-activities/update.ts`, `store.ts` `editManualActivity` | scenario |
| manual.edit.oversell-rejects | An edit that would make a later Reduce oversell is refused with the token named, and nothing changes. | H | `srv/manual/store.ts` `editManualActivity` | handler |
| manual.delete.activity | Deleting an activity is always allowed; later Reduces that now exceed the held amount are clamped and flagged "oversold" in the list. | M | `srv/manual-activities/remove.ts`, `core/manual.ts` `isReduceOversold` | handler |
| manual.future-date | An activity dated more than 5 min in the future is refused on create and edit (imports are exempt). | M | `srv/manual-activities/occurred-at.ts` | handler |
| manual.negative-values | Negative amount, price or fee is refused. | M | `srv/manual-activities/create.ts`, `update.ts` (zod) | handler |
| manual.price.fallback | A manual token's unit price is its latest priced activity (ties by creation); with no market price that is what values it. | H | `core/manual.ts` `fallbackUnitPrice`, `srv/manual/snapshot.ts` `manualUnitPrices` | unit |
| manual.history.price-at-t | Historical value at T = quantity at T × (market daily price if recognised → latest priced activity at/before T → current unit price). | H | `core/manual.ts` `tokenPriceAt`, `tokenQuantityAt` | unit |
| manual.history.daily-grid | The manual account curve has a point at the first activity, at each UTC day end, and now; editing a past activity changes past points (computed on read). | H | `core/manual.ts` `buildManualAccountSeries` | unit |
| manual.no-snapshots | Manual accounts never write snapshots (except the archive seal) and are never put in a sync round. | H | `srv/sync/round-policy.ts` `rosterFor`, `core/sync-status.ts` `isSyncableAccount` | handler |
| manual.remove-token | Removing a token from a manual account deletes only that account's activities for it; other accounts holding the token are unchanged. | H | `srv/manual-tokens/remove.ts`, `pkg/db/.../manual.ts` `detachHolding` | handler |
| manual.detail | The manual drawer lists holdings with derived amounts and every activity. | M | `srv/manual-tokens/get-account.ts`, `cmp/manual-tokens-panel.tsx`, `cmp/manual-activity-modal.tsx` | handler |
| manual.not-yours | Reading or writing activities/tokens of a foreign or missing manual account or activity fails NotFound. | H | `pkg/db/src/domains/manual.ts` `assert*Owned` | handler |
| manual.price-prefill | Picking a token pre-fills its current market price (fiat from FX) which the user can edit; no price available leaves it empty. | L | `srv/tokens/price.ts`, `srv/tokens/pricing.ts`, `cmp/token-combobox.tsx` | handler |

## 7. Portfolios, tags, pins (19)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| pf.default-exists | Every user has exactly one default portfolio, created on first need and named after the user (a clash appends " (2)"). | M | `pkg/db/src/domains/portfolios.ts` `ensureDefault` | handler |
| pf.create | Creating a portfolio stores it; a name already used is refused. | M | `srv/portfolios/create.ts` | handler |
| pf.rename | Renaming a portfolio changes its name; a taken name is refused. | L | `srv/portfolios/rename.ts` | handler |
| pf.set-default | Setting a new default leaves exactly one default, even if the switch fails halfway. | M | `pkg/db/src/domains/portfolios.ts` `setDefault` | real-PG |
| pf.delete.moves-accounts | Deleting a non-default portfolio moves its accounts to the default (nothing lost from net worth); the default can't be deleted; a foreign id is NotFound. | H | `srv/portfolios/delete.ts`, `pkg/db/.../portfolios.ts` `remove` | handler |
| pf.move-account | Moving an account to an existing or a newly named portfolio changes where it counts; its tags are dropped (tags belong to a portfolio). | M | `srv/portfolios/move-account.ts`, `pkg/db/.../portfolios.ts` `moveMembership` | handler |
| pf.select.fallback | A `?portfolio` id that is unknown or someone else's silently shows the default portfolio (no error, no leak). | H | `srv/portfolio/scope.ts` `resolveScope`, `rt/_authed.tsx` | handler |
| pf.unassigned-in-default | An account with no membership row counts in the default portfolio rather than disappearing. | M | `core/accounts-in-view.ts` `inView` | unit |
| pf.selector | The selected portfolio persists in the URL across the five pages and switching updates every number. | M | `cmp/portfolio-selector.tsx`, `rt/_authed.tsx` (`retainSearchParams`) | component |
| tags.create | Tags belong to a portfolio; a name already used in that portfolio is refused. | M | `srv/tags/create.ts`, `pkg/db/.../tags.ts` | handler |
| tags.attach-same-portfolio | A tag can be attached only to an account of the same portfolio; cross-portfolio attach is refused. | M | `srv/tags/attach.ts`, `pkg/db/.../tags.ts` | handler |
| tags.detach-delete-rename | Detaching removes one link; deleting a tag removes it from all accounts (confirm shows the count); renaming keeps links. | M | `srv/tags/{detach,delete,rename}.ts`, `cmp/account-tags-modal.tsx` | handler |
| tags.list-scoped | Tag lists and account-tag links are for the selected portfolio only. | M | `srv/tags/list.ts`, `account-tags.ts` | handler |
| pins.create-and-filter | Pinning a connector type, tag or account adds a home tab showing only the matching accounts of the portfolio; with no match it says "No accounts match this tab yet". | M | `srv/tab-pins/create.ts`, `core/accounts-in-view.ts` `accountsMatchingPin`, `rt/_authed/-home/tab/*` | handler |
| pins.cap | A portfolio holds at most 3 pins; a connector pin counts in every portfolio where it appears; the 4th is refused with a readable message. | M | `srv/tab-pins/create.ts` `assertPinCap` | handler |
| pins.update-target | Changing a pin's target re-checks the cap without counting the pin itself. | L | `srv/tab-pins/update-target.ts` | handler |
| pins.delete-not-yours | Deleting a pin removes it; a foreign pin id changes nothing. | L | `srv/tab-pins/delete.ts`, `pkg/db/.../tab-pins.ts` | handler |
| pins.unpin-landing | After unpinning, the tab strip lands on the left neighbour (else the last kind tab); a pin id no longer present falls back to Tokens. | L | `rt/_authed/-home/home-tabs.ts` `tabAfterUnpin`, `pickShownTab` | unit |
| pins.label | Pin labels resolve to connector name / `#tag` / `@account`. | L | `core/portfolio.ts` `resolvePinLabel` | unit |

## 8. Prices, tokens, FX (21)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| price.job.held-tokens | The prices job refreshes stale or missing prices of every token the user currently holds (latest snapshots + manual holdings, dust excluded), in chunks of ≤1000 per job. | H | `srv/prices/job.ts` | handler |
| price.job.bumps-version | A price refresh that wrote anything bumps the user's data version so open screens refetch. | M | `srv/prices/job.ts` `refreshPricesOf` | handler |
| price.stale-served | When the price upstream is down, the last known price keeps being served (flagged stale), never blanked or zeroed. | H | `pkg/oracle/entry/src/tokens/swr.ts`, `stale.ts`, `price.ts` | unit |
| price.read-no-network | Reading holdings never calls a price upstream; only the prices job does. | M | `pkg/oracle/entry/src/tokens/price.ts` | unit |
| price.zero-not-self-price | A price of 0 reported by an exchange is not used as the balance's own price (no $0 pinning). | H | `srv/sync/revalue.ts` `selfPriceOf` | unit |
| price.revalue-mode | At sync, self-first keeps the source's own price, source-first uses the market price for recognised tokens; with neither the provider value stays. | H | `srv/sync/revalue.ts` | unit |
| price.mark-to-market | Bitcoin, manual and custom balances store no self price and are always valued at market. | H | `srv/sync/revalue.ts`, `cn/{bitcoin,manual,custom}.ts` `valuation` | unit |
| price.fiat-balance | A fiat balance from a source is valued at amount × current FX rate; with no rate the provider value is kept. | M | `srv/sync/revalue.ts` | unit |
| tokens.mint.cross-source | The same asset reported by different chains/exchanges is recognised as one token id (ref index, then a dominant catalogue match by symbol); an unrecognised asset gets its own token id. | H | `pkg/oracle/entry/src/tokens/mint.ts`, `candidates.ts` | handler |
| tokens.mint.frozen | Token identity is fixed into the snapshot at write time; later recognition changes do not rewrite history. | M | `pkg/sync/src/account.ts` `toSnapshotRows` | unit |
| tokens.catalogue | The token picker searches the top-1000 catalogue locally; queries it can't satisfy go to the upstream; results are cached per source. | M | `srv/tokens/catalogue.ts`, `list.ts`, `shared-cache.ts`, `cmp/token-search.ts` | handler |
| tokens.search-failed | A failed upstream search shows "Search failed…" and offers manual entry. | L | `cmp/token-combobox.tsx` | component |
| tokens.picker-no-rows | Browsing or searching the picker creates no token rows; tokens are minted only on submit. | L | `srv/tokens/index.ts` | handler |
| tokens.fiat-options | The picker's Cash group lists supported fiat currencies with names in the UI language. | L | `srv/tokens/fiat-options.ts`, `list-fiat-options.ts` | unit |
| tokens.enrichment | Names, logos and prices for all the user's tokens come from one zero-network read. | M | `srv/tokens/enrichment.ts` | handler |
| prices.daily.backfill | Daily price history for manual tokens is backfilled nearest days first, ≤8 range calls per run, with a follow-up only if progress was made. | M | `srv/prices/daily.ts` | handler |
| fx.display-convert | Every money figure in the display currency = USD value ÷ (USD per unit); USD needs no rate; 10 fiat plus BTC/ETH are offered. | H | `srv/preferences/currency.ts`, `srv/preferences/fx.ts`, `hk/use-display-value.ts`, `cmp/currency-switcher.tsx` | unit |
| fx.no-rate-yet | When no rate is cached yet for the chosen currency, the page shows USD and says so ("…showing USD. It'll switch over within the hour"). | M | `srv/preferences/currency.ts`, `cmp/currency-switcher.tsx` | handler |
| fx.unknown-code | An unknown currency code falls back to USD. | L | `srv/preferences/currency-detect.ts` | unit |
| fx.refresh | FX rates are refreshed by the hourly fx job (6 h TTL); reads are cache-only. | M | `srv/sync/reference.ts` `fxJob`, `pkg/oracle/entry/src/fx.ts` | handler |
| ref-index.refresh | The global ref index refreshes daily; if missing or over 7 days old at start-up a refresh is queued; an upstream failure makes the job retry. | M | `srv/sync/ref-index.ts` | handler |

## 9. Assistant (19)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| ai.dormant | With no model key the assistant is dormant: nothing runs and the page says to add a key. | M | `srv/assistant/readiness.ts`, `rt/_authed/-assistant/index.tsx` | unit |
| ai.readiness | With keys but no default it asks to choose a model; a default whose provider has no key asks for that key. | M | `srv/assistant/readiness.ts` `readinessOf` | unit |
| ai.key.checked | Saving a key checks it with the provider: a refused key is not stored and the provider's reason is shown; an unreachable provider stores it marked unchecked. | H | `srv/assistant/keys.ts` `handleSaveModelKey` | handler |
| ai.key.sealed | A model key is stored sealed with `SECRETS_KEY` and is only ever returned as set/unset + last 4. | H | `srv/assistant/keys.ts`, `model-keys.ts` | handler |
| ai.key.untraced | Requests to model providers are not traced, so the key never lands in a span. | H | `srv/assistant/http.ts` `withProviderHttp` | unit |
| ai.key.undecryptable | A stored key that no longer opens counts as no key (no crash). | M | `srv/assistant/model-keys.ts` | handler |
| ai.key.remove | Removing a key deletes it; models from that provider are no longer usable. | M | `srv/assistant/keys.ts` | handler |
| ai.models.list | Models are listed per key (cached per key set, refreshable); a provider error is shown per provider. | M | `srv/assistant/models.ts` | handler |
| ai.default-model | Only a model the owner's keys can list may become the default; anything else is refused. | M | `srv/assistant/models.ts` `handleSetDefaultModel` | handler |
| ai.send | Sending a message (1..max chars) queues it, wakes the assistant and the reply appears in the conversation; a per-message model can be chosen. | H | `srv/assistant/conversation.ts` `handleSendMessage`, `rt/_authed/-assistant/conversation.tsx`, `composer.tsx` | scenario |
| ai.read-no-wake | Reading the conversation or timeline never creates or wakes an assistant. | M | `srv/assistant/conversation.ts`, `state.ts` | handler |
| ai.tools.own-data | Assistant tools (overview, holdings, history, token price) return the owner's own data with the same numbers the home page shows, without credentials or logos. | H | `srv/assistant/folio-tools.ts`, `portfolio-read.ts`, `tool-output.ts` | handler |
| ai.tools.read-only | No assistant tool can change Folio data. | H | `srv/assistant/folio-tools.ts` | handler |
| ai.isolation | One user's assistant can't read or write another user's assistant rows. | H | `srv/assistant/store.ts` | handler |
| ai.approval | A proposed goal change shows an approval card (proceeds at a time unless declined, or waits until expiry); approve/decline is delivered. | M | `srv/assistant/conversation.ts` `handleAnswerApproval`, `rt/_authed/-assistant/approval-card.tsx` | handler |
| ai.pause-resume | Owner pause holds until resume; a pause caused by model access failing lifts once a key/default is fixed. | M | `srv/assistant/conversation.ts`, `state.ts` `resumeIfStalled` | handler |
| ai.budget ? | Past 200k tokens a day the assistant slows; past 1.5× it stops until local midnight; settings shows tokens used today. | M | `srv/assistant/capabilities.ts`, `settings.ts` `handleGetAssistantStatus`, `pkg/bot` budget | handler |
| ai.timezone-currency | The owner's time zone must be a valid IANA zone; time zone and report currency are stored and used by zoned capabilities. | L | `srv/assistant/settings.ts`, `capabilities.ts` `ZoneBook` | handler |
| ai.host.tick | One host per process ticks every user's assistant, and stops on shutdown. | M | `srv/platform/assistant.ts`, `srv/assistant/host.ts`, `srv/platform/process.ts` | unit |

## 10. Settings, preferences, i18n (10)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| set.valuation | "Use market source price for all holdings" switches self-first ↔ source-first: current values change, history stays frozen. | H | `srv/settings/valuation.ts`, `rt/_authed/-settings/valuation-card.tsx` | scenario |
| set.hide-balances | "Hide balances" is saved server-side and blurs every money amount and quantity; tapping reveals until the window loses focus/goes background or is idle; on a cold start it fails closed (hidden) until known. | H | `srv/settings/privacy.ts`, `hk/use-balance-privacy.tsx`, `cmp/sensitive.tsx` | component |
| set.hide-balances.save-fail | A failed save shows an error toast and the toggle reverts. | L | `rt/_authed/-settings/appearance-card.tsx` | component |
| set.currency | Changing the display currency (per device) changes every money figure on all five pages. | H | `cmp/currency-switcher.tsx`, `hk/use-prefer-currency.ts` | component |
| set.number-format | Amounts and quantities are formatted per locale and currency (BTC/ETH units, small values not shown as 0). | M | `core/format-number.ts` | unit |
| set.language | UI language is English or Chinese; default from the browser (zh* → zh); every English key has a Chinese one. | L | `core/locale.ts`, `lib/i18n/*` | unit |
| set.theme | Theme is light / dark / system and persists per device. | L | `hk/use-theme.ts`, `rt/_authed/-settings/appearance-card.tsx` | component |
| set.provider-keys | Settings shows, for each upstream's required deployment key, configured or not — booleans only, never values. | M | `srv/settings/provider-keys.ts`, `up/deployment-keys.ts` | handler |
| set.update-check | Settings shows the version; "check for updates" reports latest or offers update; a new release is offered once per version. | L | `lib/pwa/service-worker.ts`, `lib/pwa/version.ts` | unit |
| set.import-warns-merge | Importing when the user already has data (archived included) first asks to confirm a merge. | L | `srv/settings/data-stats.ts`, `rt/_authed/-settings/data-card.tsx` | component |

## 11. Backup (16)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| bak.export.content | Export downloads an NDJSON file starting with a version meta line and containing tokens, portfolios, accounts, memberships, tags, account-tag links, snapshots (with balances), manual activities, pins and settings. | H | `routes/api/export.ts`, `srv/io/export-stream.ts`, `srv/io/sections.ts` | handler |
| bak.export.no-secrets | The export contains no secret field and only masked semi fields; public fields are in clear. | H | `srv/io/sections.ts` (account export via `safeView`) | handler |
| bak.export.bad-creds | An account with unreadable creds still exports (without creds); export never fails because of one bad row. | M | `srv/io/sections.ts` | handler |
| bak.export.own-only | Export contains only the signed-in user's data. | H | `routes/api/export.ts`, `srv/runtime.ts` `runForUser` | handler |
| bak.roundtrip | Export then import into an empty user reproduces accounts, portfolios (the file's default becomes the default), memberships, tags, snapshots, manual ledger, pins and settings, so totals and history match the original. | H | `srv/io/*`, `pkg/db/src/domains/transfer.ts` | scenario |
| bak.import.idempotent | Importing the same file twice adds nothing the second time; two different files merge. | H | `srv/io/sections.ts`, `transfer.ts` (find-or-create) | handler |
| bak.import.existing-stays | An account that already exists is matched, not moved to the file's portfolio. | M | `srv/io/sections.ts` `portfolioMember` | handler |
| bak.import.needs-creds | Imported exchange accounts arrive needing their secrets re-entered, with the masked key shown as a hint. | H | `srv/io/sections.ts` account import (`SEMI_PREFIX`) | handler |
| bak.import.meta-required | A file whose first record isn't the meta line, or whose version is too old / unsupported, is refused (400) with a readable message. | M | `srv/io/import.ts` `checkVersion` | handler |
| bak.import.bad-record | An invalid record is refused (400) naming the line and section, without echoing values from the file. | M | `srv/io/import.ts`, `records.ts` `describeIssue` | handler |
| bak.import.unknown-type | Records of an unknown type are skipped, so a newer file restores what this version understands. | L | `srv/io/import.ts` | handler |
| bak.import.size | An upload declared over 64 MB is refused (413) before reading; one exceeding it while streaming, or a line over 1 MB, is cut off with 413. | M | `routes/api/import.ts`, `srv/io/import-data.ts` | handler |
| bak.import.dangling | Balances whose token isn't in the file, activities without their account/token, cross-portfolio tag links and pins over the cap are skipped, not errors. | M | `srv/io/sections.ts` | handler |
| bak.import.old-dates | Old backups with activity dates that would now fail the "no future date" rule still restore. | L | `srv/io/sections.ts` (no `OccurredAt` gate) | handler |
| bak.import.partial ? | An import that fails part-way keeps the records already applied (no whole-file transaction); re-importing the file completes it without duplicates. | M | `srv/io/import-data.ts` | handler |
| bak.import.counts | A successful import reports counts per section and the UI shows them. | L | `routes/api/import.ts`, `rt/_authed/-settings/data-card.tsx` | component |

## 12. Security & privacy (17)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| sec.creds.never-out | No server fn, API route, export, assistant tool or log ever returns a secret field (plaintext or ciphertext); semi fields leave only masked. | H | `srv/creds.ts`, `srv/accounts/list.ts`, `srv/io/sections.ts`, `srv/assistant/tool-output.ts` | handler |
| sec.creds.decrypt-at-fetch | Secrets are decrypted only inside a sync fetch or a liveness probe. | M | `srv/sync/deps.ts` `fetchViaConnector`, `srv/accounts/credentials.ts` | unit |
| sec.read-only | No connector asks for a private key or seed; on-chain accounts store only addresses / xpubs; the exchange form asks for a read-only key. | H | `cn/*` creds | unit |
| sec.logs-safe ? | Logs carry account id / connector / codes / counts, never creds, addresses, job payload values or import file values. | H | `pkg/sync/src/account.ts`, `srv/jobs/registry.ts` `decodeJob`, `srv/io/import.ts` | unit |
| sec.http-spans-allowlist | Outbound HTTP spans record only allow-listed URL parts and headers (no auth headers or keyed query strings). | H | `srv/tracing.ts`, `up/runtime/http-client.ts` | unit |
| sec.not-yours | Any id belonging to another user behaves as missing (NotFound, empty, or a silent no-op) for accounts, portfolios, tags, pins, activities, tokens, sync rounds and histories — never revealing or changing their data. | H | `pkg/db/src/domains/ownership.ts`, all user-scoped ops | handler |
| sec.history-foreign-id ? | Account / token value history asked for a foreign account or token id returns nothing. | H | `srv/accounts/history.ts`, `srv/holdings/history.ts` | handler |
| sec.outbound-guard | Requests to user-chosen destinations (custom source, logos) refuse private, loopback, link-local, CGNAT and unique-local addresses after DNS and on every redirect; a name mixing public and private answers is refused; `OUTBOUND_ALLOW_PRIVATE_HOSTS` opts hosts in. | H | `srv/platform/outbound.ts`, `up/runtime/outbound-guard.ts` | unit |
| sec.logos.proxied | The client never loads a third-party image: every logo URL is `/api/logo/...` (manual/custom use inline data URIs). | M | `core/logo.ts`, `srv/connectors/registry.ts` catalog | unit |
| sec.logos.raster-only | The logo proxy passes only raster images; SVG/HTML are served as `application/octet-stream` with `nosniff`. | H | `srv/logos/serve.ts` | unit |
| sec.logos.token-private | Token logos are per-user (private cache) and an anonymous request gets the same 404 as an unknown id. | M | `routes/api/logo/token/$id.ts`, `srv/logos/token.ts` | handler |
| sec.logos.failure-caching | A missing logo is cached briefly (404, 1 h); an upstream failure returns 502 no-store; good bytes are cached per process. | L | `srv/logos/serve.ts`, `byte-cache.ts` | unit |
| sec.no-shared-cache | Every app response without its own cache-control is sent `no-store` + `Vary: Cookie`, so a proxy can't serve one user's page to another. | H | `srv/entry/cache-headers.ts`, `srv/entry/serve.ts` | unit |
| sec.persisted-cache-per-user | A different login on the same browser never restores the previous user's cached portfolio; old-build caches are discarded; records over 7 days are dropped. | H | `q/persist.ts` | unit |
| sec.lock-unmounts | Locking removes page content from the DOM (not an overlay). | M | `cmp/lock-screen.tsx` | component |
| sec.sensitive-everywhere ? | Every money amount and quantity on every page renders through `<Sensitive>`, so "hide balances" leaves none visible. | H | `cmp/sensitive.tsx` and all money renderers (`cmp/amount-ticker.tsx`, holdings, hero, accounts, insights) | component |
| sec.secrets-key-format | `SECRETS_KEY` must be base64 of 32 bytes or the app refuses to start; errors never print the value. | H | `srv/platform/config.ts` | unit |

## 13. Operations: start-up, shutdown, jobs, schedules, health (21)

| id | promise | impact | where | layer |
|---|---|---|---|---|
| ops.config.validate | At start-up every config key is checked at once; any bad key stops start-up with one error naming each key and what it should hold, never the value. | H | `srv/platform/config.ts` `validateConfig`, `srv/platform/process.ts` | unit |
| ops.config.pglite-prod | A `pglite://` database URL is refused in production. | M | `srv/platform/config.ts` `pgliteRefusal` | unit |
| ops.migrations | Pending migrations are applied at start-up before the server listens. | H | `srv/platform/database.ts` `openDatabase` | real-PG |
| ops.db.pooler ? | Behind a transaction pooler (`DATABASE_PREPARE=false`) the app works; a pooler refusing timeout parameters still lets it start. | M | `srv/platform/database.ts` | real-PG |
| ops.health | `/api/health` answers 200 `{status:"ok"}` when the database answers, 503 otherwise, without the reason in the body. | H | `routes/api/health.ts`, `srv/platform/health.ts` | handler |
| ops.static-files | Hashed assets are served long-cached; the shell and service worker are revalidated each load; a missing file with an extension is 404, never the HTML shell. | M | `srv/platform/static-files.ts` | unit |
| ops.shutdown.order | On SIGTERM/SIGINT the process stops listening (open requests get 10 s), stops schedules, the assistant and the worker (running job finishes or releases its claim), settles after-response work, closes the DB and exits 0 — all within 35 s. | H | `srv/platform/shutdown.ts`, `srv/platform/process.ts` | unit |
| ops.shutdown.crash | An uncaught exception or unhandled rejection runs the same ordered stop and exits 1; a second signal or crash joins the running shutdown. | M | `srv/platform/shutdown.ts` `watchProcess` | unit |
| ops.shutdown.deadline | If shutdown overruns 35 s the process exits anyway. | M | `srv/platform/shutdown.ts` | unit |
| ops.start.no-block | Schedule catch-up and the ref-index check don't delay the server from listening. | M | `srv/platform/process.ts` `startBackground` | unit |
| ops.jobs.one-at-a-time | One in-process worker runs one job at a time; it wakes on enqueue and polls every 30 s to recover a missed wake or a DB outage. | M | `srv/jobs/worker.ts` | unit |
| ops.jobs.retry-bury | A failing job retries with backoff (30 s, 60 s, 120 s) up to 4 attempts, then is buried with its reason after its give-up step runs. | H | `srv/jobs/runner.ts`, `srv/jobs/constants.ts` | unit |
| ops.jobs.died-mid-run | A job whose final attempt never finished (process died) is buried without running again. | M | `srv/jobs/runner.ts` | unit |
| ops.jobs.timeout | A job past its timeout is cut off and treated as an unfinished attempt; long kinds extend their lease so they aren't claimed twice. | M | `srv/jobs/runner.ts` | unit |
| ops.jobs.unknown-dropped | A stored job of unknown kind or invalid payload is dropped (logged without values), not retried. | L | `srv/jobs/registry.ts` `resolveJob`, `runner.ts` | unit |
| ops.jobs.prune-dead | Dead jobs older than 7 days are deleted daily at 04:15 UTC. | L | `srv/schedules/list.ts` `pruneDeadJobs` | handler |
| ops.schedules.catch-up | A tick is recorded only after its run succeeds (a failed run retries with backoff); ticks missed while down collapse into one run at start; a never-seen schedule runs once at start. | M | `srv/platform/scheduler.ts`, `srv/schedules/ticks.ts` | unit |
| ops.schedules.daily | At 23:00 UTC the ref-index job and each user's prune-notes and catalogue jobs are queued. | M | `srv/schedules/list.ts` `fanOutDaily` | handler |
| ops.data-version | Every write to a user-owned table bumps that user's data version (assistant tables excluded); the client polls it and refetches only the keys mapped to that change. | H | `pkg/db` data-version triggers, `q/data-version.ts`, `q/refresh.ts` | real-PG |
| ops.refresh-map | Each mutation refreshes every screen whose data it changed (e.g. adding an account updates totals, list and sync pill). | M | `q/refresh.ts` `REFRESH_MAP`, mutation call sites | component |
| ops.advisory-lock | One user's concurrent writes are serialised (no duplicate same-hour snapshot, no portfolio left without a default). | M | `pkg/db/src/database.ts` (advisory lock) | real-PG |

---

## Totals

| area | points | H | M | L |
|---|---|---|---|---|
| 1 Sign-in & lock | 24 | 13 | 7 | 4 |
| 2 Accounts | 38 | 15 | 18 | 5 |
| 3 Sync & background | 28 | 7 | 15 | 6 |
| 4 Sources | 19 | 13 | 4 | 2 |
| 5 Views & money maths | 32 | 12 | 14 | 6 |
| 6 Manual ledger | 25 | 16 | 7 | 2 |
| 7 Portfolios, tags, pins | 19 | 2 | 12 | 5 |
| 8 Prices, tokens, FX | 21 | 7 | 10 | 4 |
| 9 Assistant | 19 | 7 | 11 | 1 |
| 10 Settings, i18n | 10 | 3 | 2 | 5 |
| 11 Backup | 16 | 6 | 7 | 3 |
| 12 Security & privacy | 17 | 12 | 4 | 1 |
| 13 Operations | 21 | 6 | 13 | 2 |
| **total** | **289** | **119** | **124** | **46** |

## Where intended behaviour was least clear

- **Import atomicity** (`bak.import.partial ?`): the file is applied line by line with no
  whole-file transaction; whether a half-applied import is intended or tolerated is not stated.
- **Foreign ids**: some ops fail `NotFound` (credentials, sync, portfolios, manual), others are
  silent no-ops (rename, archive, remove account, delete pin, tag ops). CLAUDE.md says "NotFound
  covers not yours"; which of the two each op should do is not written down.
- **Assistant kernel capabilities** (budget, quiet hours, dreaming, schedule, goals/approval
  timing) live in `@folio/bot`; only their wiring is visible in the app, so their user-facing
  promises are partly inferred.
- **Account histories with a foreign id** (`sec.history-foreign-id ?`): `getAccountHistory` /
  `getTokenValueHistory` pass ids straight to user-scoped reads; that they return empty is inferred.
- **`<Sensitive>` coverage** (`sec.sensitive-everywhere ?`): a rule in CLAUDE.md, with no single
  enforcement point found.
- **Session lifetime / rate limiting** depend on better-auth configuration; observable behaviour
  inferred from options, not from app code.
- **Zerion** is declared as a fallback provider but `selectProvider` picks Rabby; when Zerion is
  ever used was not clear.
