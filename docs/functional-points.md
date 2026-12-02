# Folio functional points

The list of what Folio promises its users and operators, and which test keeps each promise. Each row
is one observable promise that can break on its own. Rows come from the product (routes, components,
server fns, API routes, jobs, schedules, connectors, upstreams, CLAUDE.md rules) and from tests that
protect behaviour no row named yet. `?` after an id = inferred, not confirmed from code.

**How a row is verified** (`.claude/skills/testing/SKILL.md`): break the production line that keeps
the promise; a test must go red. If none does, the row is a gap: write the test, then break the line
again to see it fail. Restore the line afterwards.

**`protected by`**: the test that went red when the promise was broken, as `path :: "test name"`
(two tests when the promise has two halves). Other values: `e2e needed` / `open` with the reason;
`?` = the named test no longer exists and the row needs a re-check; `—` = no break-check recorded
yet. A note in brackets after a test names the part of the promise that test does not cover.

**A new feature adds its rows here**, each with the test that protects it, in the same change.

Impact: **H** wrong money / data loss / secret leak / cannot sign in or sync; **M** feature unusable
but obvious; **L** cosmetic or rare.
Layer (cheapest honest one): `unit` (pure logic, golden fixtures), `handler` (case in the resource's
`*.cases.ts`, real DB on PGlite), `scenario` (`apps/web/tests/server/scenarios.test.ts`,
cross-handler flow), `component` (`*.test.tsx`, jsdom), `e2e` (Playwright, real browser + built
server), `real-PG` (`@folio/db` test on a real server).

Path prefixes: `srv/` = `apps/web/src/lib/server/` · `rt/` = `apps/web/src/routes/` ·
`cmp/` = `apps/web/src/components/` · `core/` = `apps/web/src/lib/core/` · `q/` =
`apps/web/src/lib/queries/` · `hk/` = `apps/web/src/lib/hooks/` · `pkg/` = `packages/` ·
`up/` = `packages/upstreams/entry/src/` · `cn/` = `packages/connectors/entry/src/connectors/` ·
`t/` = `apps/web/tests/` · `upt/` = `packages/upstreams/entry/tests/`.

---

## 1. Sign-in & lock (24)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| auth.signup.creates-and-signs-in | Signing up with email + password (no email verification) creates the user, signs them in and lands on Overview. | H | `rt/-login/index.tsx`, `srv/session/auth.ts` (better-auth `emailAndPassword`) | e2e | `t/server/routes/api.cases.ts` :: "returns an NDJSON attachment containing only the caller's accounts"; `t/login-page.test.tsx` :: "empty Name: uses the part of the email before @ as the name for signUp.email" (browser flow: e2e not run) |
| auth.signup.default-name | Sign-up with a blank name stores a name derived from the email. | L | `rt/-login/derive-default-name.ts` | unit | — |
| auth.signin.ok | Correct email + password signs in and navigates to `/`. | H | `rt/-login/index.tsx`, `routes/api/auth/$.ts` | e2e | `t/login-page.test.tsx` :: "submit: calls signIn.email with the entered credentials, goes home on success" (real better-auth sign-in: e2e not run) |
| auth.signin.wrong-password | A wrong password shows a readable error, keeps the form, creates no session, and the busy state clears. | H | `rt/-login/index.tsx` `submitEmailAuth` | component | `t/login-page.test.tsx` :: "server returns an error: shows it, does not navigate" |
| auth.signin.autofill-once | Browser-autofilled credentials auto-submit exactly once (a wrong autofilled password does not loop). | M | `rt/-login/index.tsx` autofill effect | component | — |
| auth.passkey.signin | "Sign in with passkey" and conditional (autofill) passkey sign-in sign the user in; a cancelled ceremony shows no error loop. | H | `rt/-login/index.tsx` `onPasskey`, `srv/session/auth.ts` passkey plugin | e2e | `t/login-page.test.tsx` :: "autofill ceremony cancelled or failed: no error shown, the form stays usable"; `t/login-page.test.tsx` :: "click the entry: signIn.passkey, on success cancels autofill first then goes home" (WebAuthn ceremony: e2e not run) |
| auth.passkey.rp-from-base-url | Passkeys are bound to the host of `BETTER_AUTH_URL` (rpID = hostname, origin = full origin) and every ceremony requires user verification. | M | `srv/session/passkey-rp.ts`, `srv/session/auth.ts` | unit | — |
| auth.passkey.prompt | After email sign-in on a passkey-capable device with zero passkeys, an "add passkey" prompt appears; "Don't ask again" persists per device; a failed add still goes home. | L | `rt/-login/passkey-prompt.ts`, `rt/-login/index.tsx` | component | — |
| auth.guard.redirect | Opening any authed page without a session redirects to `/login` and forgets the persisted query cache. | H | `rt/_authed.tsx` `beforeLoad`, `q/persist.ts` `forgetQueryCache` | e2e | e2e needed: the redirect is only in Playwright specs not yet run; forgetting the cache on redirect has no test |
| auth.server-fn.401 | Every server fn except `getSession` refuses a request without a session (no data returned, no write). | H | `srv/session/require-auth.ts`, every `srv/*/index.ts` | handler | `t/server/require-auth.test.ts` :: "no session -> throws a 401 Response, downstream does not run"; `t/server-fn-auth.test.ts` :: "each uses requireAuth and runEffect, unless exempt" |
| auth.api-routes.401 | `/api/sync`, `/api/export`, `/api/import` answer 401 without a session and do nothing. | H | `routes/api/{sync,export,import}.ts`, `srv/session/route-auth.ts` | handler | `t/server/routes/api.cases.ts` :: "all three endpoints return 401 and touch nobody's data" |
| auth.session.lifetime ? | A session lasts 7 days and is renewed daily; a session revoked elsewhere stays usable here for at most 5 min (cookie cache). | M | `srv/session/auth.ts` | handler | — |
| auth.rate-limit.per-client ? | Behind a proxy with `CLIENT_IP_HEADER` / `TRUSTED_PROXIES`, sign-in rate limits are per client, not shared by everyone. | M | `srv/session/auth.ts` `advanced.ipAddress` | handler | — |
| auth.signout.clears-everything | Sign-out (after confirm) ends the session, clears the IndexedDB cache, lock flag and last-active, and other open tabs stop writing the cache. | H | `rt/_authed/-settings/user-card.tsx`, `q/persist.ts`, `hk/use-idle-lock.ts` `clearIdleLockState` | component | `t/settings-user-card.test.tsx` :: "confirm: signs out, clears idle-lock state and query cache, then goes to /login" |
| auth.signout.failure | A failed sign-out shows "Couldn't sign out" and leaves the user signed in. | L | `rt/_authed/-settings/user-card.tsx` | component | — |
| lock.idle.locks | With auto-lock on, after the chosen idle time (1/5/15/30 min) the app locks: page content unmounts and in-memory queries are dropped. | H | `hk/use-idle-lock.ts`, `hk/idle-lock.ts`, `cmp/lock-screen.tsx`, `q/persist.ts` `lockQueryCache` | component | `t/use-idle-lock.test.tsx` :: "concrete tier elapses: locks (baseline)"; `t/lock-screen.test.tsx` :: "on lock: wipes storage and drops queries nobody has mounted from memory" |
| lock.idle.background-tab | A tab returning from background (visibility/pageshow/focus) past the timeout is locked even if its timers were throttled. | H | `hk/use-idle-lock.ts` | component | `t/use-idle-lock.test.tsx` :: "back from the background past the timeout, its timer throttled: %s locks" |
| lock.reload-cannot-bypass | Reloading or opening the app in a new tab while locked stays locked; locking propagates to other tabs, unlocking does not. | H | `hk/use-idle-lock.ts` `readLockFlag` | e2e | `t/use-idle-lock.test.tsx` :: "new tab mounts with the lock flag already set (locked elsewhere): locked initially" (real reload: e2e not run) |
| lock.unlock-passkey-only | The lock screen unlocks only with a passkey (no password); a failed or cancelled verify shows "Couldn't verify — try again" and stays locked; sign-out is offered. | H | `cmp/lock-screen.tsx` | e2e | `t/lock-screen.test.tsx` :: "a passkey that fails to verify: says so and stays locked" |
| lock.no-restore-while-locked | While locked, the persisted query cache is not restored and the on-disk copy is deleted. | H | `q/persist.ts` `start(..., {locked})`, `rt/_authed.tsx` | unit | `t/query-persist.test.ts` :: "page opened while locked: not restored, and that record is deleted" (route wiring in `rt/_authed.tsx`: e2e needed) |
| lock.enable-registers-passkey | Turning auto-lock on verifies/registers this device's passkey; no biometrics or a failed registration shows a message and leaves it off. | M | `rt/_authed/-settings/passkey/auto-lock-card.tsx`, `register-passkey.ts` | component | — |
| lock.clock-backwards | A clock that went backwards never triggers a lock. | L | `hk/idle-lock.ts` `shouldLock` | unit | — |
| passkey.manage | Settings lists passkeys (marks "This device", kind), renames and removes one after confirm; a removed passkey can no longer sign in. | M | `rt/_authed/-settings/passkey/index.tsx`, `passkey.ts` | e2e | — |
| passkey.add | "Add passkey" registers one and it appears in the list; a stale session asks to sign in again first. | M | `rt/_authed/-settings/passkey/register-passkey.ts` | e2e | — |

## 2. Accounts (41)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| accounts.add.shape-validated | Creating an account validates each field (EVM `0x`+40 hex; BTC address or xpub/ypub/zpub; non-empty for Solana/Sui/Cosmos/CEX); a bad field is named in the error and nothing is stored. | H | `srv/connectors/registry.ts` `validate`, `cn/*` creds | handler | `t/server/accounts/create.cases.ts` :: "malformed EVM address → the real shape gate names the field, nothing written" |
| accounts.add.liveness-wrong-creds | Credentials the provider rejects give "could not verify them — please check them and try again" and store nothing. | H | `srv/connectors/registry.ts` (`provider.validateAccount`), `srv/accounts/create.ts` | handler | `t/server/accounts/create.cases.ts` :: "bad address / fake key → probe fails, nothing written, message reaches the frontend" |
| accounts.add.liveness-upstream-down | If the provider is unreachable during the check, it is retried once (≤1.5 s wait) and then fails with an upstream error (not "wrong credentials"); nothing stored. | M | `srv/connectors/registry.ts` `validateRetryPolicy` | handler | — |
| accounts.add.liveness-long-retry-after | A Retry-After longer than 1.5 s fails the form immediately instead of hanging. | L | `srv/connectors/registry.ts` | handler | — |
| accounts.add.secret-sealed | Exchange secret and passphrase are stored AES-GCM encrypted with `SECRETS_KEY`; the API key (semi) and addresses are stored plaintext. | H | `srv/accounts/create.ts` `raw2sealed`, `srv/creds.ts` `sealCreds` | handler | `t/server/accounts/create.cases.ts` :: "CEX account → secret encrypted at rest, public/semi plaintext"; `t/creds.test.ts` :: "encrypts only secret fields; public/semi stay plaintext; round-trips" |
| accounts.add.blank-fields | Blank optional fields are stored as absent; a blank required field fails validation. | M | `srv/accounts/create.ts` `createAccountFor` | handler | — |
| accounts.add.into-portfolio | A new account joins the chosen portfolio, or the default when none is given. | H | `pkg/db/src/domains/accounts.ts` `create` | handler | `t/server/accounts/create.cases.ts` :: "with portfolioId → filed under that portfolio, not the default"; `pkg/db/tests/portfolios.test.ts` :: "createAccount puts the new account in the default Portfolio" |
| accounts.add.foreign-portfolio | Creating into a portfolio id that is not the user's fails NotFound and stores no account. | H | `pkg/db/src/domains/accounts.ts`, `ownership.ts` | handler | `t/server/accounts/create.cases.ts` :: "someone else's portfolioId → rejected, no account written anywhere" |
| accounts.add.unknown-connector | An unknown connector id is refused as invalid input. | L | `srv/connectors/registry.ts` | handler | — |
| accounts.add.custom-needs | For the custom source, a config that needs a key or address refuses creation without it ("required by this config"); a config the upstream refuses shows our own reason. | M | `cn/custom.ts` `needs`, `srv/connectors/registry.ts` | handler | — |
| accounts.add.first-sync | After adding a non-manual account the client queues its sync, waits for it, and the account's holdings appear without a manual refresh. | H | `rt/_authed/-accounts/add-account-modal.tsx`, `q/account-sync.ts` `syncAccountAndWait` | scenario | `t/add-account-modal.test.tsx` :: "created → accounts list refreshes at once, and again after the background sync (balances in)"; `t/account-sync.test.ts` :: "queued in a round → seeds the cache, then polls the round until it settles" (whole chain: e2e needed) |
| accounts.add.first-sync-placeholder | During the first 10 min of a new account without any snapshot, Overview shows "Syncing…" instead of $0; an account that keeps failing stops showing it after that. | M | `core/portfolio.ts` `isFirstSyncPending`, `rt/_authed/-home/index.tsx` | unit | — |
| accounts.add.grid | The add-account grid offers on-chain, exchange, perp-DEX and manual connectors with proxied logos; the custom source is not offered. | L | `srv/connectors/read.ts`, `cmp/connector-grid.tsx`, `rt/_authed/-accounts/add-account-modal.tsx` | component | — |
| accounts.list.safe-view | The account list returns public creds as stored, semi creds masked, secret creds never, plus `needsCredentials` / `missingCreds`. | H | `srv/accounts/list.ts`, `srv/creds.ts` `safeView` | handler | `t/server/accounts/list.cases.ts` :: "secret fields never returned, semi fields masked" |
| accounts.list.unreadable-creds | An account whose stored creds are corrupt lists as "needs credentials" instead of breaking the page. | M | `srv/accounts/list.ts`, `srv/creds.ts` `readStoredCreds` | handler | — |
| accounts.list.portfolio-scoped | The list shows only the selected portfolio's accounts (archived ones in an "Archived (n)" section); an unknown portfolio id shows the default's. | H | `srv/accounts/list.ts`, `srv/portfolio/scope.ts` | handler | `t/server/portfolio/scope.cases.ts` :: "account list returns only this portfolio's accounts, with membership" |
| accounts.list.share-of-total | Each active row shows its live value and % of total; archived accounts are excluded from the denominator; active rows sort by value. | M | `rt/_authed/-accounts/list-rows.ts` | unit | — |
| accounts.list.status | Each row shows one status in priority order: missing credentials > never synced > stale (> 3 days) > "Synced <when>". | M | `core/sync-status.ts` `accountSyncStatus` | unit | — |
| accounts.list.focus | `?focus=<accountId>` (from the sync panel) scrolls to that row once and then drops the param. | L | `rt/_authed/-accounts/index.tsx` | component | — |
| accounts.creds.replace | Re-entering creds replaces the given fields after a liveness check; a secret not re-entered is kept; a blank optional field is cleared; a blank required field means unchanged. | H | `srv/accounts/credentials.ts` | handler | `t/server/accounts/credentials.cases.ts` :: "re-entering only the secret is judged with the kept key, which stays stored" |
| accounts.creds.replace-rejected | New creds that fail validation/liveness leave the stored creds exactly as they were. | H | `srv/accounts/credentials.ts` | handler | `t/server/accounts/credentials.cases.ts` :: "new key fails probe → old creds kept intact, user not locked out" |
| accounts.creds.not-yours | Replacing creds on a missing or foreign account id fails NotFound and writes nothing. | H | `srv/accounts/credentials.ts` | handler | `t/server/accounts/credentials.cases.ts` :: "someone else's account → rejected, their creds untouched" |
| accounts.creds.custom-key-follows-host | For the custom source, changing the host or the key's placement (header ↔ query) drops the stored key instead of sending it to the new destination. | H | `cn/custom.ts` `keepsSecrets`, `srv/creds.ts` `carryOverCreds` | handler | `pkg/connectors/entry/tests/connectors/custom.test.ts` :: "keeps the key while the host stays and it sends one; drops it otherwise" |
| accounts.creds.undecryptable | If stored secrets can't be decrypted (e.g. rotated `SECRETS_KEY`), the user is told to enter them all again; nothing is half-saved. | M | `srv/accounts/credentials.ts` | handler | — |
| accounts.creds.imported-hint | An imported account awaiting creds shows "Click to add credentials" with the recorded masked hint; entering a different key shows the mismatch warning but still saves. | M | `cmp/credential-form.tsx`, `srv/creds.ts` `SEMI_PREFIX` | component | — |
| accounts.creds.saved-then-syncs ? | After creds are saved the UI says "Saved, syncing…" and a sync of that account starts. | M | `cmp/credential-form.tsx` | component | — |
| accounts.rename | Renaming changes the label everywhere (list, holdings sources, sync panel for new rounds); a blank label is refused; a foreign id changes nothing. | M | `srv/accounts/rename.ts` | handler | — |
| accounts.archive.out-of-totals | Archiving removes the account from the total, holdings, 24h gain, sync rounds and pin targets, while it stays listed under Archived with "Sealed <date>". | H | `q/portfolio-overview-compose.ts` (totals exclude archived on the client), `srv/accounts/archive.ts`, `core/accounts-in-view.ts` | scenario | `t/portfolio-overview-hooks.test.tsx` :: "no narrowing: only active accounts count, archived are excluded" |
| accounts.archive.chart-keeps-past | After archiving, past chart points still include the account and the curve has no artificial drop at the right edge. | M | `core/history.ts` (ArchivedAt), `srv/portfolio/get-history.ts` | unit | — |
| accounts.archive.manual-seal | Archiving a manual account writes one snapshot with its ledger value at that moment, so its frozen value is shown afterwards; an empty manual account writes none. | H | `srv/manual/store.ts` `sealManualAccount` | handler | `t/server/accounts/archive-seal.cases.ts` :: "after seal + archive, the per-account detail includes it with the sealed-moment value"; `t/server/accounts/archive.cases.ts` :: "archiving a manual account with no tokens left → no sealing snapshot" |
| accounts.archive.idempotent | Archiving an already-archived account does not move its seal date or write a second seal. | L | `srv/accounts/archive.ts` | handler | — |
| accounts.archive.drops-pins | Archiving deletes home pins that target the account; unarchiving does not bring them back. | M | `srv/accounts/archive.ts` | handler | — |
| accounts.unarchive | Unarchiving returns the account to totals and to sync rounds. | M | `srv/accounts/archive.ts` | handler | — |
| accounts.remove | Deleting (after confirm) removes the account with its snapshots, manual activities, memberships and tag links; a missing/foreign id is a silent no-op. | H | `srv/accounts/remove.ts`, `pkg/db/src/domains/accounts.ts` | handler | `t/server/accounts/rename.cases.ts` :: "removing someone else's account → theirs remains"; `pkg/db/tests/queries.test.ts` :: "cascades snapshots when the account is deleted" |
| accounts.history.synced | An account's value chart for 7d / 30d / 1y / all reads hourly points (≤7d), daily totals (30d) or min-max sampled points (1y/all, spikes kept). | M | `srv/accounts/history.ts` | handler | — |
| accounts.history.manual | A manual account's chart is computed from its ledger and ends at a live point; an archived manual account has no live point. | M | `srv/accounts/history.ts`, `srv/manual/store.ts` | handler | — |
| accounts.detail.holdings | The account drawer lists that account's holdings repriced live (active) or at frozen snapshot values (archived), with DeFi/perp sections. | M | `rt/_authed/-accounts/account-detail-sheet.tsx`, `core/portfolio.ts` `accountRowsFromRaw` | unit | — |
| accounts.notes.shown | An account's latest note (e.g. "Wallets not synced: Earn") is visible on the account. | M | `cmp/notes/*`, `srv/sync/deps.ts` (note passthrough) | component | — |
| accounts.list.avatar-stack | Each account row shows token / protocol / perp-coin avatars by size: dust dropped, perp equity excluded, shorts by notional, DeFi logos via the proxy. | L | `rt/_authed/-accounts/list-stack-items.ts`, `cmp/avatar-stack.tsx` | unit | — |
| accounts.add.label-required | Creating or renaming an account, portfolio or tag with a name that is blank after trimming is refused. | L | `srv/accounts/create.ts` `CreateAccountInput`, `srv/portfolios/{create,rename}.ts`, `srv/tags/{create,rename}.ts` | handler | — |
| accounts.creds.trimmed | Pasted credential values are trimmed before validation and sealing, so a stray space or newline does not break sync. | M | `srv/accounts/credentials.ts` `ReplaceCredentialsInput` | handler | — |

## 3. Sync & background (31)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| sync.manual.round-all | "Sync now" opens a round for the selected portfolio containing every active, non-manual account (fresh ones included) and returns its state at once. | H | `routes/api/sync.ts`, `srv/sync/round-start.ts` `startSyncRound`, `hk/use-sync-round.ts` | handler | `t/server/sync/round.cases.ts` :: "automatic round skips just-synced accounts; manual round forces all" |
| sync.manual.no-duplicate-round | A second "Sync now" while a round runs returns the running round; accounts not yet in it are added, nothing runs twice. | M | `srv/sync/round-start.ts` `claimPortfolio` | handler | — |
| sync.round-has-job | A round is never stored without the job that runs it (same transaction), and the worker is woken after commit. | H | `pkg/db/src/domains/sync-rounds.ts` `open`/`enlist`, `srv/sync/round-start.ts` | real-PG | `pkg/db/tests/sync-rounds.test.ts` :: "a failing job insert rolls the round back" |
| sync.auto.stale-only | Opening Overview with data older than 1 h starts one silent auto round per portfolio per mount; accounts with fresh data are entered as skipped and not fetched. | M | `hk/use-sync-round.ts`, `srv/sync/round-policy.ts` `skipFresh`, `core/sync-status.ts` | handler | — |
| sync.auto.planning-fallback | If deciding which accounts are fresh fails, the auto round runs every account. | L | `srv/sync/round-start.ts` | handler | — |
| sync.round.progress-view | Polling a round shows `settled / total`, the account now syncing, synced / failed (label + upstream message) / need-keys / skipped counts. | M | `srv/sync/get-round.ts`, `srv/sync/status.ts` `syncRoundView` | unit | — |
| sync.round.never | A portfolio that never had a round reads `null` ("never synced"), distinct from a round that just started; a foreign portfolio id also reads `null`. | L | `srv/sync/get-round.ts` | handler | — |
| sync.round.interrupted | A round past its TTL without finishing reads "stopped partway — sync again", and a new round can then open. | M | `srv/sync/status.ts`, `pkg/db/.../sync-rounds.ts` | unit | — |
| sync.round.vanished | Accounts archived or deleted mid-round settle as skipped and are dropped from N once the round is done. | L | `srv/sync/round-job.ts` `syncAccounts`, `status.ts` | handler | — |
| sync.account.single | Syncing one account queues it (joining the live round, re-running it even if already settled there) and the client sees that account's own result. | M | `srv/sync/run.ts`, `srv/sync/round-start.ts` `startAccountRound` | handler | — |
| sync.account.known-skips | Syncing a manual account answers "manual", an archived one "skipped", one missing creds "missing credentials" — immediately, with nothing queued. | M | `srv/sync/run.ts` | handler | — |
| sync.account.not-yours | Syncing a missing or foreign account id fails NotFound. | H | `srv/sync/run.ts` | handler | `t/server/sync/run.cases.ts` :: "account belongs to someone else -> NotFound, no request sent" |
| sync.success.snapshot | A successful account sync stores one snapshot whose balances carry amount, USD value, kind, platform, token id and self price, and whose total equals the sum of the (revalued) rows. | H | `pkg/sync/src/account.ts` `finish`, `srv/sync/deps.ts` | scenario | `t/server/scenarios.test.ts` :: "2 data: each row keeps amount, value, kind, chain, token and self price; the total is their sum" |
| sync.snapshot.same-hour | Two syncs of one account within the same hour leave one snapshot for that hour (the later one). | M | `pkg/db/src/domains/snapshots.ts` `write({collapseSameHour})` | real-PG | — |
| sync.failure.isolated | One account failing does not stop the others; it settles "failed" with the upstream's message. | H | `pkg/sync/src/account.ts`, `srv/sync/round-job.ts` | handler | `t/server/sync/consume.cases.ts` :: "one account failing upstream: the other still syncs, the failed one keeps the upstream's message and no snapshot" |
| sync.failure.keeps-last | A failed sync writes no snapshot, so the last good values keep showing. | H | `pkg/sync/src/account.ts` | scenario | `pkg/sync/tests/orchestrator.test.ts` :: "exhausted retries give ok:false (isolated) and no snapshot" |
| sync.retry.transient | Rate-limit / timeout / 5xx failures are retried (3 attempts total) honouring Retry-After capped at 5 s; auth, refused and parse failures are not retried. | M | `pkg/sync/src/retry.ts` | unit | — |
| sync.timeout | A provider call longer than 20 s counts as unreachable and is retried. | M | `pkg/sync/src/retry.ts` `once` | unit | — |
| sync.needs-keys | An account missing creds settles "needs keys", counted neither as synced nor failed. | M | `pkg/sync/src/account.ts`, `srv/sync/round-policy.ts` `outcomeOf` | handler | — |
| sync.degrade.mint | If token recognition fails, the snapshot is still written (without token ids). | M | `pkg/sync/src/account.ts` `bestEffort` | unit | — |
| sync.degrade.revalue | If revaluation fails, provider values are kept and the total is the provider's total. | M | `pkg/sync/src/account.ts` | unit | — |
| sync.round.follow-ups | When a round finishes, the user's prices / daily-prices / fx / platforms / defi-logos jobs are queued in the same transaction. | M | `srv/sync/round-job.ts` `finishRound`, `srv/jobs/user-jobs.ts` | handler | — |
| sync.round.batched | A round with more accounts than fit one run continues in a follow-up run of the same job until none are pending. | L | `srv/sync/round-job.ts` `runRound` | handler | — |
| sync.round.give-up | When the round's job fails its last attempt, every still-pending account is recorded failed, the round closes and follow-ups are queued. | M | `srv/sync/round-job.ts` `giveUpRound` | handler | — |
| sync.round.stale-job | A job for a round that has since been replaced does nothing. | L | `srv/sync/round-job.ts` | handler | — |
| sync.sweep.hourly | At :30 every hour each user gets one round per portfolio (every syncable account in exactly one); a user with nothing to sync still gets follow-up jobs; one user's failure does not block others. | H | `srv/schedules/list.ts` `sweepAllUsers`, `srv/sync/round-start.ts` `fanOutAllUsers` | handler | `t/server/sync/sweep.cases.ts` :: "one round per portfolio, each holding only its own accounts"; `t/server/sync/fan-out-users.cases.ts` :: "a user defect -> the rest are still enqueued, nothing throws, one counted as failed" |
| sync.notes.prune | Daily, notes older than 7 days are pruned from snapshots, but each account's latest note is kept. | L | `srv/sync/note-retention.ts`, `pkg/db/.../snapshots.ts` `pruneNotes` | handler | — |
| sync.pill.freshness | The header pill turns yellow when the newest data is over 26 h old ("24h change has lost its baseline") or an account needs attention (missing creds, never synced, stale), oldest first. | M | `core/sync-status.ts` `summarizeSync`, `cmp/sync-status.tsx`, `rt/_authed/-home/header-sync.tsx` | unit | — |
| sync.round.bounded-concurrency | A round fetches at most `SYNC_CONCURRENCY` accounts at once, and every account still settles. | M | `srv/sync/round-job.ts`, `pkg/sync` `syncUserStream` | handler | — |
| sync.round.resume-after-stop | A round job stopped mid-run (shutdown) leaves the unfinished accounts pending; the next run of the same job fetches only those. | M | `srv/sync/round-job.ts` `runRound` | handler | — |
| sync.round.legacy-jobs | `sync-account` jobs queued by the previous version still run after a deploy: the first runs and closes its whole round, the rest find nothing pending, and a give-up closes it failed. | L | `srv/sync/round-job.ts` `legacySyncAccountJob` | handler | — |

## 4. Sources: connectors & upstreams (27)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| src.evm.rabby | An EVM address syncs through Rabby (no key) across all chains: spot tokens per chain plus DeFi positions with their protocol. | H | `cn/evm/index.ts`, `up/balance/rabby/*` | unit | `upt/balance/rabby/upstream.test.ts` :: "wallet rows then protocol rows" |
| src.evm.zerion ? | Zerion is a fallback EVM provider needing `ZERION_API_KEY`; without the key it fails `auth` before any request. | L | `up/balance/zerion/*` | unit | — |
| src.coinstats | Solana / Sui / Cosmos addresses sync through CoinStats with `COINSTATS_API_KEY`. | H | `cn/{solana,sui,cosmos}.ts`, `up/balance/coinstats/*` | unit | `upt/balance/coinstats/upstream.test.ts` :: "sends X-API-KEY and parses balances" |
| src.bitcoin.address | A BTC address syncs its confirmed balance (pending excluded) from Blockbook, which reports value 0; sync then values it at market price (`price.mark-to-market`). | H | `cn/bitcoin/*`, `up/balance/blockbook/*`, `srv/sync/revalue.ts` | unit | `upt/balance/blockbook/upstream.test.ts` :: "recorded response → expected spot row (confirmed → amount, value 0, details in note)" |
| src.bitcoin.xpub | An xpub/ypub/zpub (with chosen script type Legacy / Nested / Native / Taproot) sums all derived addresses; an unparseable extended key is a credentials failure, not an upstream one. | H | `pkg/clients/bitcoin-derive`, `up/balance/blockbook/upstream.ts` | unit | `upt/balance/blockbook/upstream.test.ts` :: "a bare xpub follows the chosen script type (taproot → tr() descriptor)"; `upt/balance/blockbook/upstream.test.ts` :: "invalid extended key (junk) → false, fails before any request" |
| src.binance.buckets | A Binance key reports Spot, USDⓈ-M futures, COIN-M futures, Funding and Earn (flexible + locked); verification needs only Spot permission. | H | `up/balance/binance/*` | unit | `upt/balance/binance/upstream.test.ts` :: "five wallets on three hosts: spot / funding / earn priced by the ticker, perps by themselves" |
| src.binance.ticker-required | If any price-dependent bucket succeeded but the price ticker failed, the account sync fails rather than writing a futures-only snapshot. | H | `up/balance/binance/upstream.ts` | unit | `upt/balance/binance/upstream.test.ts` :: "ticker down while a priced wallet was read: the whole account fails, retryable" |
| src.cex.partial-permission | A CEX bucket failing for permission or shape is dropped, the rest is stored, and the account gets a note naming the missing wallets. | H | `up/runtime/buckets.ts` `bestEffortVerdict`, `failedBucketsNote` | unit | `upt/runtime/buckets.test.ts` :: "names every failed bucket; a permission failure asks to check the key" |
| src.cex.transient-fails-whole | Any transient bucket failure (rate limit / timeout / 5xx) fails the whole account so a partial snapshot never overwrites real holdings. | H | `up/runtime/buckets.ts` | unit | `upt/runtime/buckets.test.ts` :: "transient mixed with permission errors: fails with the transient one (the reason to retry)" |
| src.cex.all-failed | If every bucket fails the sync fails; an empty snapshot never wipes the account. | H | `up/runtime/buckets.ts` | unit | `upt/runtime/buckets.test.ts` :: "total failure (even if all are "waiting does not help"): whole failure, no empty snapshot" |
| src.okx | OKX needs key + secret + passphrase and reports spot balances. | H | `cn/okx.ts`, `up/balance/okx/*` | unit | `upt/balance/okx/upstream.test.ts` :: "signs ISO timestamp + GET + requestPath, base64, with all four OK-ACCESS headers"; `upt/balance/okx/upstream.test.ts` :: "maps the recorded balance details to expected-balances" |
| src.bybit | Bybit key + secret reports balances. | H | `cn/bybit.ts`, `up/balance/bybit/*` | unit | `upt/balance/bybit/upstream.test.ts` :: "maps recorded UNIFIED coins to expected-unified-balances" |
| src.hyperliquid | Hyperliquid reports perp equity and positions (size, entry, liq. price, margin); a never-traded address is valid and empty. | H | `cn/hyperliquid.ts`, `up/balance/hyperliquid/*` | unit | `upt/balance/hyperliquid/upstream.test.ts` :: "maps the recorded response to expected-balances (kind-split, no role)" |
| src.custom | The custom source fetches from a user-described JSON API (host/path/query/auth/pagination/rows/fields), valued mark-to-market. | M | `cn/custom.ts`, `up/balance/custom/*` | unit | — |
| src.errors.tiers | Every upstream reports failures only as auth / rate-limit / blocked / unavailable / refused / parse; a changed response shape is a parse error, never garbage rows. | M | `pkg/upstreams/basic/src/errors.ts`, `up/runtime/http.ts` | unit | — |
| src.deployment-key-missing | An upstream whose deployment key is missing fails `auth` before making any request. | H | `up/runtime/define.ts` | unit | `upt/deployment-keys.test.ts` :: "a missing key fails as auth before any request" |
| src.rate-budget-shared | Rate budgets for a deployment key / egress IP are shared across all users and requests of the process. | M | `up/runtime/ratelimit.ts` | unit | — |
| src.stale-reference-cache | Near-static upstream lists (e.g. chain ids) fall back to the last value when a refresh fails. | L | `up/runtime/stale-cache.ts` | unit | — |
| src.platform-from-provider | A balance's platform (chain/venue) comes from the provider and connector, never parsed from the token ref. | M | `pkg/sync/src/platform.ts` `platformOf` | unit | — |
| src.bitcoin.node-rotation | Blockbook has several public nodes; a rate-limited, 5xx or unreachable node hands over to the next (each tried once, start rotated), while 4xx / rejected / unreadable answers don't switch; an override pins one node. | M | `up/balance/blockbook/upstream.ts`, `up/runtime/define.ts` (mirrors) | unit | — |
| src.bitcoin.xpub-addresses | An xpub account notes its last used and next receive addresses (with explorer links), pending sats as "Unconfirmed", and the per-address distribution of non-zero balances. | L | `up/balance/blockbook/parse.ts` | unit | — |
| src.okx.earn-residual | OKX earn value that the itemised savings/staking rows don't explain becomes one "OKX Earn (Uncategorized)" row counted into net worth, only when the gap is over a threshold and every earn item is priced. | M | `up/balance/okx/parse.ts` `earnResidualRow` | unit | — |
| src.cex.no-price-not-zero | A CEX coin the exchange doesn't price (OKX `eqUsd` 0/empty, Bybit `usdValue` 0, Binance missing ticker) is stored with no price and value 0, never a 0 price, so the oracle values it. | H | `up/balance/{okx,bybit,binance}/parse.ts` | unit | `upt/balance/okx/upstream.test.ts` :: "exchange gives no price (%s): price omitted, value 0, not posing as a zero price"; `upt/balance/binance/upstream.test.ts` :: "an unpriced coin → value 0, price omitted" (anchor; break-check to do) |
| src.cex.signing | CEX requests are signed over exactly the query sent (Binance/Bybit hex, OKX base64 with ISO timestamp + path + query), and the secret and passphrase never appear in the URL or a header. | H | `up/balance/{binance,bybit,okx}/api.ts` | unit | `upt/balance/bybit/upstream.test.ts` :: "every bucket signs its own query; the secret is neither in the URL nor the headers"; `upt/balance/binance/upstream.test.ts` :: "signs the query in send order, appends signature last, apiKey in a header" (anchor; break-check to do) |
| src.custom.config-rules | A custom-source config is refused at save and again at fetch when it names an IP literal, localhost / `.local` / `.internal` / single-label / IP-echo host, a forbidden or proxy header, a key-like fixed query name, an unsafe path (`..`, encoded slash, protocol-relative), or unknown placeholders (the deployment's own domain: `sec.custom-own-domain`). A stored address can't escape its path segment or be only dots. | H | `up/balance/custom/config.ts`, `upstream.ts` `checkRules` | unit | `upt/balance/custom/upstream.test.ts` :: "refuses %s without a request"; `upt/balance/custom/upstream.test.ts` :: "an address that is only dots is refused before any request" (anchor; break-check to do) |
| src.custom.pagination | The custom source follows page numbers or cursors up to a page cap and says so in a note. It stops on a repeated or cycling page/cursor without double-counting, and on a 404 or a row-less later page; a row-less later page is noted. | M | `up/balance/custom/api.ts` | unit | — |
| src.empty-account | An account that holds nothing (no buckets, an empty custom source, a never-traded Hyperliquid address) syncs as empty, not as a failure. | M | `up/runtime/buckets.ts`, `up/balance/custom/*`, `up/balance/hyperliquid/parse.ts` | unit | — |

## 5. Portfolio views & money maths (44)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| view.total.sum | Total value = Σ each active account's live total in the selected portfolio; archived accounts (dropped in the browser) and other portfolios (dropped by the server read) are excluded. | H | `core/portfolio.ts` `buildOverview`, `deriveLiveAccountTotals`; `q/portfolio-overview-compose.ts` (`usePortfolioOverview`); `srv/portfolio/snapshots.ts`, `srv/accounts/list.ts` | scenario | `t/server/portfolio/overview.cases.ts` :: "perp underwater → total is negative, not clamped to 0"; `t/portfolio-overview-hooks.test.tsx` :: "no narrowing: only active accounts count, archived are excluded" |
| view.total.live-reprice | A stored balance is repriced on read: mark-to-market rows at the current market price; others by valuation mode (self-first: snapshot self price; source-first: market price); no price → frozen USD value. | H | `core/portfolio.ts` `liveValue`, `pkg/oracle/basic` `valuate` | unit | `t/live-value.test.ts` :: "source price missing + no own price: frozen usdValue as fallback"; `t/live-value.test.ts` :: "enrich-not-reprice self-first: uses own price (selfPrice), ignores source price" |
| view.total.matches-chart | The hero total equals the chart's live (last) point. | M | `core/portfolio.ts` `deriveLiveAccountTotals` | unit | — |
| view.holdings.merge-by-token-id | The same token across chains, venues and accounts appears as one holding (amounts and values summed) keyed by token id; same symbol with different token ids stays separate; rows without a token id never merge. | H | `core/portfolio.ts` `buildCanonicalHoldings` | unit | `t/aggregate.test.ts` :: "same token across chains + exchange + manual → one row; bridged variant separate, total unchanged"; `t/aggregate.test.ts` :: "rows without token_id get one row each by balance id, not one merged nameless row" |
| view.holdings.spot-only | Holdings aggregate spot (fungible) balances only; DeFi and perp stay per-account sections; perp equity never becomes a holding. | H | `core/portfolio.ts`, `core/balance-kind.ts` | unit | `t/aggregate.test.ts` :: "allowlist: defi / perp positions stay out of Holdings (spot only)" |
| view.holdings.zero | A holding whose total is exactly 0 is hidden; a negative one is shown. | M | `core/portfolio.ts` `buildCanonicalHoldings` | unit | — |
| view.holdings.order | Holdings are sorted by value, largest first. | L | `core/portfolio.ts` | unit | — |
| view.holdings.dust | Holdings under $1 fold into "N small holdings" (only when the list is long enough). | L | `rt/_authed/-home/holdings/tokens/index.tsx` | component | — |
| view.holdings.sources | A token's drawer lists where it is held, grouped by platform (chain/venue, with account counts) and by account, values summing to the holding. | M | `rt/_authed/-home/holdings/tokens/source-groups.ts`, `token-sheet.tsx` | unit | — |
| view.holdings.token-history | A token's drawer charts its spot value over time across the portfolio's accounts. | M | `srv/holdings/history.ts`, `core/portfolio.ts` `tokenValueHistoryFromRaw` | handler | — |
| view.gain24h.portfolio | 24h gain = live total now − total from each account's snapshot 24 h ago (latest in [now−7d, now−24h]); % is relative to the start value; deposits count as gain. | H | `core/portfolio.ts` `endpointGain`, `srv/portfolio/snapshots.ts` (`after`) | scenario | `t/portfolio-overview-hooks.test.tsx` :: "24h gain reads the baseline from the [now−7d, now−24h] window; accounts without one are left out" |
| view.gain24h.no-baseline | Accounts with no snapshot in that window are left out of both sides of the gain; if none has one the gain shows "—", never $0. | H | `core/portfolio.ts` `buildOverview` | unit | `t/overview-model.test.ts` :: "no baseline (empty start group) -> portfolio and holdings null, UI renders `—`, not 0"; `t/overview-model.test.ts` :: "random portfolios: holding-row gains sum to the headline gain" |
| view.gain24h.non-positive-start | A start value ≤ 0 shows the gain amount with no percentage. | M | `core/portfolio.ts` `endpointGain` | unit | — |
| view.gain24h.per-holding | Each holding's 24h gain compares spot value of that token id now vs 24 h ago; tokens sold out since appear as zero-value rows so row gains sum to the total. | H | `core/portfolio.ts` `buildOverview` | unit | `t/overview-model.test.ts` :: "all ETH swapped to USDC -> ETH keeps a row: value 0, gain -3000; rows sum to headline" |
| view.gain24h.defi | Each account's DeFi protocol group shows its own 24h gain; with no baseline it shows "—". | M | `core/portfolio.ts`, `core/account-view.ts` `mergeDefiGroups` | unit | — |
| view.gain24h.account | Each account row shows its own 24h gain with the same rules; archived accounts show none. | M | `core/portfolio.ts` `attachAccountHoldingGains` | unit | — |
| view.gain24h.manual | A manual account's 24h start value comes from its ledger at now−24h (historical price); a manual account younger than 24 h has no baseline. | H | `srv/manual/store.ts` `injectManualPrevSnapshots` | handler | `t/server/portfolio/endpoint-gain.cases.ts` :: "manual account: baseline is its ledger 24h ago at that day's price; one opened today has none" |
| view.hero.metrics | The hero's "Top today" / "Worst today" are the holdings with the largest / smallest 24h gain amount; "Stablecoin" share = (fiat + listed stablecoins) / total, hidden when total ≤ 0. | M | `rt/_authed/-home/hero/hero-stats.ts` | unit | — |
| view.allocation | Insights allocation by token / chain / account shows the top 4 slices plus "Others", drops non-positive slices, and slices sum to the holdings subtotal. | M | `rt/_authed/-insights/allocation.ts`, `allocation-pie.tsx` | unit | `t/allocation.test.ts` :: "non-positive slices are dropped" (that part only) |
| view.history.portfolio | The net-worth chart (7d/30d/1y/all) at time T = Σ each in-portfolio account's latest snapshot at or before T, plus manual accounts' ledger curve, ending at the live total. | H | `srv/portfolio/get-history.ts`, `core/history.ts` `buildPortfolioHistory` | handler | `t/server/portfolio/get-history.cases.ts` :: "7d (raw snapshot) window → only this portfolio's accounts, summed per instant"; `t/server/portfolio/get-history.cases.ts` :: "30d window → a manual account's ledger curve is added to the snapshot accounts" |
| view.history.resolution | ≤7d uses hourly points, 30d daily, 1y/all min-max sampled; spikes survive, the first and the live last point are always kept (no fake dip). | M | `core/history-range.ts`, `core/history.ts`, `pkg/db/.../history-minmax.ts` | unit | — |
| view.history.moved-account | Moving an account to another portfolio moves its whole past curve with it. | M | `core/accounts-in-view.ts` `accountIdsInView`, `srv/portfolio/get-history.ts` | handler | — |
| view.history.too-few-points | With fewer than two points the chart says "The trend will appear once it's ready". | L | `rt/_authed/-home/hero/trend-panel.tsx`, `rt/_authed/-insights/portfolio-chart.tsx` | component | — |
| view.defi.sections | DeFi positions show per account per protocol with value; unknown protocol falls under a fallback group. | M | `core/account-view.ts` `toAccountSections`, `rt/_authed/-home/holdings/defi/index.tsx` | unit | — |
| view.perp.positions | Perp positions show size, entry, mark, uPnL (and % of entry notional), liq. price, margin usage; an equity-only perp account is still shown. | H | `rt/_authed/-home/holdings/perp/*`, `core/account-view.ts` | unit | `t/perp.test.ts` :: "profitable long: 2400 / (12x3180)"; `t/overview-model.test.ts` :: "equity but no positions -> kept in sections (perp.equity set, positions empty)" |
| view.perp.liq-risk | The liquidation ring is safe / warn / danger by direction-aware distance from mark to liq.; a position past liquidation reads danger; missing data shows no ring. | H | `rt/_authed/-home/holdings/perp/liq-risk.ts` | unit | `t/perp.test.ts` :: "mark past liquidation (underwater / dirty snapshot) -> d clamps to 0 -> danger, not falsely safe"; `t/perp-positions.test.tsx` :: "past the liquidation price -> full ring (terminal), buffer shows 0%" |
| view.tabs.kind | Overview always has a Tokens tab; Perps and DeFi tabs appear only when the portfolio has them. | L | `rt/_authed/-home/home-tabs.ts` | unit | — |
| view.empty | A portfolio with no accounts shows "No accounts yet. Add one"; accounts without a snapshot show "No snapshot yet". | M | `rt/_authed/-home/index.tsx` | component | — |
| view.snapshots.server-scope | The snapshots read returns only accounts of the selected portfolio (filtered on the server), synthesising manual accounts at `at`. | H | `srv/portfolio/snapshots.ts` | handler | `t/server/portfolio/snapshots.cases.ts` :: "portfolio-scoped: another portfolio's manual account is not synthesized"; `t/server/portfolio/snapshots.cases.ts` :: "portfolio-scoped: other portfolios' snapshots not returned" |
| view.snapshots.clock-skew | A live read includes a snapshot slightly in the future (server clock ahead). | L | `srv/portfolio/snapshots.ts` | handler | — |
| view.shell.stalled | When the server can't be reached the shell says "Can't reach the server. Retrying…" and recovers on its own. | M | `rt/_authed.tsx` `StalledShell` | component | — |
| view.section-error | A section that fails to load shows "Couldn't load this." without breaking the rest of the page. | L | `cmp/query-boundary.tsx` | component | — |
| view.no-skeleton-flash | Revisiting a page with cached data shows it without a skeleton flash; slow parts (tags, values, cards, charts) suspend behind their own boundary with the same body as fallback; a value failure keeps the list. | M | `rt/_authed/-accounts/index.tsx`, `rt/_authed/-home/hero/index.tsx`, `rt/_authed/-insights/index.tsx`, `rt/_authed/-settings/index.tsx` | unit (source scan) | — |
| view.prefetch | Page prefetch (route loader and page switcher) returns without awaiting; the merged route awaits only the portfolio list and sync-summary inputs; prefetched keys match what the page reads, so the first paint does not refetch within the hour. | M | `q/prefetch-pages.ts`, `rt/_authed/{-$page}.tsx`, `q/portfolio-overview-compose.ts` | unit | — |
| view.query-retry | Browser queries retry with backoff (account and portfolio lists forever, until success); the server never retries; a session-expiry redirect is not retried. | M | `q/constants.ts` | unit | — |
| view.sections.order | Overview holdings sections (tokens / perps / DeFi) are ordered by subtotal; empty sections are hidden; ties are stable. | L | `rt/_authed/-home/holdings/section-list.tsx` | unit | — |
| view.badges.overflow | Tag badges and the token sheet's account list fold past their slots into "+N" (the tail takes one slot; exactly `max` does not fold; the drawer never folds). | L | `cmp/tag-badges.tsx` `collapseToSlots` | unit | — |
| view.connector-label-fallback | Before the connector catalog loads, connector labels show proper names (EVM, OKX), never raw ids. | L | `core/logo.ts` `connectorLabelFallback` | unit | — |
| view.platforms.names | Chain / venue names and logos come from a cached upstream table (one batched read, zero network on display); an unknown key shows a capitalised fallback name; a missing chain is cached briefly so it doesn't refetch the table each time. | L | `pkg/oracle/entry/src/platforms.ts` | unit | — |
| view.splash | The cold-start splash is released once hydrated + router idle + minimum time, or at the hard timeout (an update in progress keeps it), and is then removed from the DOM, leaving no invisible layer that blocks clicks; app CSS is not render-blocking. | M | `rt/-root/splash.tsx`, `rt/-root/splash-lifecycle.ts`, `rt/-root/pwa-head.ts` | component | — |
| view.shell.skeleton-no-data | The server-prerendered skeleton shell (served to everyone) renders with no providers and holds no user data or numbers. | M | `cmp/app-shell.tsx` `AppShellSkeleton` | component | — |
| view.hero.decoration | With nothing held and a zero total the hero shows a decorative curve; as soon as anything is held (even worth 0, or a negative net) it never draws the fake curve next to a real figure. | L | `rt/_authed/-home/hero/portfolio-hero.tsx`, `trend-panel.tsx` | component | — |
| view.section-error.self-heal | A failed section retries by itself after a delay and resets when its target changes (e.g. another pin), instead of staying broken. | L | `cmp/query-boundary.tsx` | component | — |
| ui.hover-detail | Row details open on hover in a portal (not clipped), close after a delay (not on a pointer passing by), stay open while the pointer moves into them, and close on an outside click. | L | `cmp/hover-detail.tsx` | component | — |

## 6. Manual ledger (26)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| manual.create | Creating a manual account with label + token + amount + unit price stores one "set" activity dated now (price stored only if > 0) and the account is valued amount × price. | H | `srv/accounts/create.ts`, `srv/manual/store.ts` `createManualAccount` | handler | `t/server/accounts/create.cases.ts` :: "manual account → token declaration and opening activity are both written" |
| manual.create.no-token | A manual account with no token is refused. | L | `srv/manual/store.ts` | handler | — |
| manual.create.refill | Creating a manual account queues a daily-prices backfill for its token so its history needn't wait an hour. | M | `srv/accounts/create.ts` `handleCreateAccountAndRefill`, `srv/prices/daily.ts` | handler | — |
| manual.token.picked-identity | A token picked from the catalogue keeps its market identity (it merges with the same token from wallets/exchanges and is market-priced). | H | `srv/manual/store.ts` `mintHolding` | handler | `t/server/scenarios.test.ts` :: "3 display: aggregates with the same USDC picked manually into one row, quantities added" |
| manual.token.typed-custom | A typed (not picked) symbol becomes a custom token that never matches a known token. | H | `srv/manual/store.ts` `manualTokenRef` | handler | `t/server/scenarios.test.ts` :: "1 stored: one token row, only the `manual/custom:` ref, **not** the upstream one" |
| manual.token.forged-ticket | A picker ticket under a namer we do not issue is treated as typed (custom), not trusted. | H | `srv/manual/store.ts`, `pkg/oracle/basic` `tokenTicket.decode` | handler | `t/server/manual/create-account.cases.ts` :: "well-formed ticket but foreign namer -> also treated as no coin picked, no symbol matching" |
| manual.token.fiat | A fiat cash holding (EUR, JPY, …) is valued at the live FX rate and counts toward stablecoin share; re-picking it in the drawer keeps it fiat. | H | `srv/manual/store.ts` `manualFiatRefs`, `loadManualAccountDetail` | handler | `t/manual-snapshot.test.ts` :: "ref null but tokenId in the fiat map -> goes through FX (production shape)"; `t/server/manual/detail.cases.ts` :: "fiat holding: ticket uses the fiat ref and decodes back to the same fiat identity" |
| manual.fold.order | A holding's amount = its activities folded by date, then creation order: Increase adds, Reduce subtracts, Adjust (set) resets. | H | `core/manual.ts` `deriveAmount`, `inFoldOrder` | unit | `t/manual-activity.test.ts` :: "orders by occurredAt then createdAt (insertion order tiebreak)"; `t/manual-activity.test.ts` :: "set resets baseline (prior activity ignored), then deltas apply" |
| manual.fold.clamp | A Reduce larger than the amount held clamps that step to 0 (hold 1, sell 2 → 0, buy 1 → 1); holdings never go negative. | H | `core/manual.ts` `foldStep` | unit | `t/manual-activity.test.ts` :: "clamps at 0 per step: oversell mid-way zeroes out and carries no debt forward" |
| manual.fold.float | Selling exactly what is held leaves exactly 0 despite float error (no ghost holding, no false oversell). | M | `core/manual.ts` tolerance | unit | — |
| manual.batch.oversell-rejects | Adding activities where any Reduce exceeds what was held at its date rejects the whole batch, names the token, and stores nothing. | H | `srv/manual-activities/create.ts`, `srv/manual/batch.ts`, `store.ts` `addManualActivities` | handler | `t/server/manual/activity-create.cases.ts` :: "second of three overdraws → none written (atomic)"; `t/manual-batch.test.ts` :: "checks in date order, not list order (an edit can move an activity before a reduce)" |
| manual.batch.same-token | Several drafts for the same token in one batch land on one holding. | M | `srv/manual/batch.ts` `planManualBatch` | handler | — |
| manual.edit.applies | Editing an activity's type / amount / price / fee / date / memo is stored and the account value, history and 24h gain follow. | H | `srv/manual-activities/update.ts`, `store.ts` `editManualActivity` | scenario | `t/server/manual/activity-update.cases.ts` :: "changing the price → the account is valued at the new price" |
| manual.edit.oversell-rejects | An edit that would make a later Reduce oversell is refused with the token named, and nothing changes. | H | `srv/manual/store.ts` `editManualActivity` | handler | `t/server/manual/activity-update.cases.ts` :: "edit that overdraws → rejected, original unchanged" |
| manual.delete.activity | Deleting an activity is always allowed; later Reduces that now exceed the held amount are clamped and flagged "oversold" in the list. | M | `srv/manual-activities/remove.ts`, `core/manual.ts` `isReduceOversold` | handler | — |
| manual.future-date | An activity dated more than 5 min in the future is refused on create and edit (imports are exempt). | M | `srv/manual-activities/occurred-at.ts` | handler | — |
| manual.negative-values | Negative amount, price or fee is refused. | M | `srv/manual-activities/create.ts`, `update.ts` (zod) | handler | — |
| manual.price.fallback | A manual token's unit price is its latest priced activity (ties by creation); with no market price that is what values it. | H | `core/manual.ts` `fallbackUnitPrice`, `srv/manual/snapshot.ts` `manualUnitPrices` | unit | `t/manual-activity.test.ts` :: "two at the same instant -> the later-entered one wins (same as quantity folding)" |
| manual.history.price-at-t | Historical value at T = quantity at T × (market daily price if recognised → latest priced activity at/before T → else 0: the server passes unit price 0, so a token with no priced activity and no daily prices draws at $0 in history even when its live value is not 0). | H | `core/manual.ts` `tokenPriceAt`, `tokenQuantityAt`; `srv/manual/store.ts` `loadHistoryTokens` | unit | `t/manual-history.test.ts` :: "(2) ledger price: latest priced activity with occurredAt <= T" |
| manual.history.daily-grid | The manual account curve has a point at the first activity, at each UTC day end, and now; editing a past activity changes past points (computed on read). | H | `core/manual.ts` `buildManualAccountSeries` | unit | `t/manual-history.test.ts` :: "(1) injected priceAt (oracle history) drives price per day; curve follows across days" |
| manual.no-snapshots | Manual accounts never write snapshots (except the archive seal) and are never put in a sync round. | H | `srv/sync/round-policy.ts` `rosterFor`, `core/sync-status.ts` `isSyncableAccount` | handler | `t/sync-status.test.ts` :: "manual is not a sync source → excluded"; `t/server/sync/round.cases.ts` :: "list = in the current portfolio, active, non-manual -- same criterion as the page header summary" |
| manual.remove-token | Removing a token from a manual account deletes only that account's activities for it; other accounts holding the token are unchanged. | H | `srv/manual-tokens/remove.ts`, `pkg/db/.../manual.ts` `detachHolding` | handler | `t/server/manual/token-remove.cases.ts` :: "tokenId from my other account → succeeds, deletes nothing" |
| manual.detail | The manual drawer lists holdings with derived amounts and every activity. | M | `srv/manual-tokens/get-account.ts`, `cmp/manual-tokens-panel.tsx`, `cmp/manual-activity-modal.tsx` | handler | — |
| manual.not-yours | Reading or writing activities/tokens of a foreign or missing manual account or activity fails NotFound. | H | `pkg/db/src/domains/manual.ts` `assert*Owned` | handler | `pkg/db/tests/manual-token.test.ts` :: "editing another user's activity gives NotFound and the row is unchanged" |
| manual.price-prefill | Picking a token pre-fills its current market price (fiat from FX) which the user can edit; no price available leaves it empty. | L | `srv/tokens/price.ts`, `srv/tokens/pricing.ts`, `cmp/token-combobox.tsx` | handler | — |
| manual.date-picker | The activity date/time wheels change only their own field, clamp the day to the month's end (Jan 31 → Feb), and zero milliseconds. | M | `cmp/date-time-wheel.tsx` | component | — |

## 7. Portfolios, tags, pins (21)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| pf.default-exists | Every user has exactly one default portfolio, created on first need and named after the user (a clash appends " (2)"). | M | `pkg/db/src/domains/portfolios.ts` `ensureDefault` | handler | — |
| pf.create | Creating a portfolio stores it; a name already used is refused. | M | `srv/portfolios/create.ts` | handler | — |
| pf.rename | Renaming a portfolio changes its name; a taken name is refused. | L | `srv/portfolios/rename.ts` | handler | — |
| pf.set-default | Setting a new default leaves exactly one default, even if the switch fails halfway. | M | `pkg/db/src/domains/portfolios.ts` `setDefault` | real-PG | — |
| pf.delete.moves-accounts | Deleting a non-default portfolio moves its accounts to the default (nothing lost from net worth); the default can't be deleted; a foreign id is NotFound. | H | `srv/portfolios/delete.ts`, `pkg/db/.../portfolios.ts` `remove` | handler | `t/server/portfolios/delete.cases.ts` :: "deleting someone else's portfolio → theirs remains"; `t/server/portfolios/delete.cases.ts` :: "deleting one with members → accounts fall back to the default portfolio" |
| pf.move-account | Moving an account to an existing or a newly named portfolio changes where it counts; its tags are dropped (tags belong to a portfolio). | M | `srv/portfolios/move-account.ts`, `pkg/db/.../portfolios.ts` `moveMembership` | handler | — |
| pf.select.fallback | A `?portfolio` id that is unknown or someone else's silently shows the default portfolio (no error, no leak). | H | `srv/portfolio/scope.ts` `resolveScope`, `rt/_authed.tsx` | handler | `t/server/portfolio/scope.cases.ts` :: "unknown portfolio id (someone else's / deleted) → silently default, not empty" |
| pf.unassigned-in-default | An account with no membership row counts in the default portfolio rather than disappearing. | M | `core/accounts-in-view.ts` `inView` | unit | — |
| pf.selector | The selected portfolio persists in the URL across the five pages and switching updates every number. | M | `cmp/portfolio-selector.tsx`, `rt/_authed.tsx` (`retainSearchParams`) | component | — |
| tags.create | Tags belong to a portfolio; a name already used in that portfolio is refused. | M | `srv/tags/create.ts`, `pkg/db/.../tags.ts` | handler | — |
| tags.attach-same-portfolio | A tag can be attached only to an account of the same portfolio; cross-portfolio attach is refused. | M | `srv/tags/attach.ts`, `pkg/db/.../tags.ts` | handler | — |
| tags.detach-delete-rename | Detaching removes one link; deleting a tag removes it from all accounts (confirm shows the count); renaming keeps links. | M | `srv/tags/{detach,delete,rename}.ts`, `cmp/account-tags-modal.tsx` | handler | — |
| tags.list-scoped | Tag lists and account-tag links are for the selected portfolio only. | M | `srv/tags/list.ts`, `account-tags.ts` | handler | — |
| pins.create-and-filter | Pinning a connector type, tag or account adds a home tab showing only the matching accounts of the portfolio; with no match it says "No accounts match this tab yet". | M | `srv/tab-pins/create.ts`, `core/accounts-in-view.ts` `accountsMatchingPin`, `rt/_authed/-home/tab/*` | handler | — |
| pins.cap | A portfolio holds at most 3 pins; a connector pin counts in every portfolio where it appears; the 4th is refused with a readable message. | M | `srv/tab-pins/create.ts` `assertPinCap` | handler | — |
| pins.update-target | Changing a pin's target re-checks the cap without counting the pin itself. | L | `srv/tab-pins/update-target.ts` | handler | — |
| pins.delete-not-yours | Deleting a pin removes it; a foreign pin id changes nothing. | L | `srv/tab-pins/delete.ts`, `pkg/db/.../tab-pins.ts` | handler | — |
| pins.unpin-landing | After unpinning, the tab strip lands on the left neighbour (else the last kind tab); a pin id no longer present falls back to Tokens. | L | `rt/_authed/-home/home-tabs.ts` `tabAfterUnpin`, `pickShownTab` | unit | — |
| pins.label | Pin labels resolve to connector name / `#tag` / `@account`. | L | `core/portfolio.ts` `resolvePinLabel` | unit | — |
| tags.name-normalise | Typed tag names drop leading `#` and whitespace; typing an existing name (any case) attaches it instead of creating a duplicate; a rename equal to the old name writes nothing. | L | `cmp/tag-input.tsx` | component | — |
| tags.optimistic | Attaching, detaching, creating and deleting a tag shows at once and rolls back with an error toast on failure (create-ok-but-attach-failed undoes both). | L | `cmp/account-tags-modal.tsx` | component | — |

## 8. Prices, tokens, FX (31)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| price.job.held-tokens | The prices job refreshes stale or missing prices of every token the user currently holds (latest snapshots + manual holdings, dust excluded), in chunks of ≤1000 per job. | H | `srv/prices/job.ts` | handler | `t/server/sync/prices.cases.ts` :: "asks only for what is held now: the latest snapshot's coins above dust, plus manual holdings" |
| price.job.bumps-version | A price refresh that wrote anything bumps the user's data version so open screens refetch. | M | `srv/prices/job.ts` `refreshPricesOf` | handler | — |
| price.stale-served | When the price upstream is down, the last known price keeps being served (flagged stale), never blanked or zeroed. | H | `pkg/oracle/entry/src/tokens/swr.ts`, `stale.ts`, `price.ts` | unit | `pkg/db/tests/user-token-store.test.ts` :: "write then read back; expiry doesn't delete, reads come back stale"; `pkg/oracle/entry/tests/tokens.test.ts` :: "upstream down: returns 0 and degraded, does not throw" |
| price.read-no-network | Reading holdings never calls a price upstream; only the prices job does. | M | `pkg/oracle/entry/src/tokens/price.ts` | unit | — |
| price.zero-not-self-price | A price of 0 reported by an exchange is not used as the balance's own price (no $0 pinning). | H | `srv/sync/revalue.ts` `selfPriceOf` | unit | `t/revalue.test.ts` :: "self-first with own price 0: treated as no price, falls back to source price" |
| price.revalue-mode | At sync, self-first keeps the source's own price, source-first uses the market price for recognised tokens; with neither the provider value stays. | H | `srv/sync/revalue.ts` | unit | `t/server/scenarios.test.ts` :: "2 data: with the market source price switched on, the next sync stores the market value and keeps the wallet's price" |
| price.mark-to-market | Bitcoin and custom balances store no self price at sync and are always valued at market (for Bitcoin this holds anyway, as Blockbook reports value 0); manual accounts never sync, and their synthesized snapshots carry no self price. | H | `srv/sync/revalue.ts`, `srv/sync/deps.ts`, `cn/{bitcoin,manual,custom}.ts` `valuation`, `srv/manual/snapshot.ts` | unit | `t/server/scenarios.test.ts` :: "2 data: no market price, so the source's value is stored, never as a selfPrice" |
| price.fiat-balance | A fiat balance from a source is valued at amount × current FX rate; with no rate the provider value is kept. | M | `srv/sync/revalue.ts` | unit | — |
| tokens.mint.cross-source | The same asset reported by different chains/exchanges is recognised as one token id (ref index, then a dominant catalogue match by symbol); an unrecognised asset gets its own token id. | H | `pkg/oracle/entry/src/tokens/mint.ts`, `candidates.ts` | handler | `pkg/oracle/entry/tests/mint.test.ts` :: "USDC from six sources lands on one Token (on-chain contract / exchange / perp / manual pick)"; `pkg/oracle/entry/tests/mint.test.ts` :: "a contract not in the map never merges into a major by symbol, even if its symbol says USDC" |
| tokens.mint.frozen | Token identity is fixed into the snapshot at write time; later recognition changes do not rewrite history. | M | `pkg/sync/src/account.ts` `toSnapshotRows` | unit | — |
| tokens.catalogue | The token picker searches the top-1000 catalogue locally; queries it can't satisfy go to the upstream; results are cached per source. | M | `srv/tokens/catalogue.ts`, `list.ts`, `shared-cache.ts`, `cmp/token-search.ts` | handler | — |
| tokens.search-failed | A failed upstream search shows "Search failed…" and offers manual entry. | L | `cmp/token-combobox.tsx` | component | — |
| tokens.picker-no-rows | Browsing or searching the picker creates no token rows; tokens are minted only on submit. | L | `srv/tokens/index.ts` | handler | — |
| tokens.fiat-options | The picker's Cash group lists supported fiat currencies with names in the UI language. | L | `srv/tokens/fiat-options.ts`, `list-fiat-options.ts` | unit | — |
| tokens.enrichment | Names, logos and prices for all the user's tokens come from one zero-network read. | M | `srv/tokens/enrichment.ts` | handler | — |
| prices.daily.backfill | Daily price history for manual tokens is backfilled nearest days first, ≤8 range calls per run, with a follow-up only if progress was made. | M | `srv/prices/daily.ts` | handler | — |
| fx.display-convert | Every money figure in the display currency = USD value ÷ (USD per unit); USD needs no rate; 10 fiat plus BTC/ETH are offered. | H | `srv/preferences/currency.ts`, `srv/preferences/fx.ts`, `hk/use-display-value.ts`, `cmp/currency-switcher.tsx` | unit | `t/value-delta.test.tsx` :: "shows the USD value divided by the display currency's USD rate" |
| fx.no-rate-yet | When no rate is cached yet for the chosen currency, the page shows USD and says so ("…showing USD. It'll switch over within the hour"). | M | `srv/preferences/currency.ts`, `cmp/currency-switcher.tsx` | handler | — |
| fx.unknown-code | An unknown currency code falls back to USD. | L | `srv/preferences/currency-detect.ts` | unit | — |
| fx.refresh | FX rates are refreshed by the hourly fx job (6 h TTL); reads are cache-only. | M | `srv/sync/reference.ts` `fxJob`, `pkg/oracle/entry/src/fx.ts` | handler | — |
| ref-index.refresh | The global ref index refreshes daily; if missing or over 7 days old at start-up a refresh is queued; an upstream failure makes the job retry. | M | `srv/sync/ref-index.ts` | handler | — |
| tokens.picker-keyboard | The token picker works from the keyboard (↓/↑ + Enter selects, Esc / outside click collapses without changing the selection; Enter with no results goes to manual entry). | L | `cmp/token-combobox.tsx` | component | — |
| tokens.refresh-dedupe | Refreshing stale picker prices sends one upstream request per distinct token, however many times it is listed. | L | `srv/tokens/refresh-prices.ts` | handler | — |
| tokens.info-refresh | A recognised token's symbol / name / logo follow the upstream (e.g. MATIC→POL, symbol uppercased), refreshed when stale or when identity changes; the connector's own logo stays as the fallback; an upstream miss blanks nothing. | M | `pkg/oracle/entry/src/tokens/*` `refreshStale`, `pkg/db/.../tokens.ts` `putInfo` / `fillInfo` | unit | — |
| ref-index.empty-never-clears | An empty or delisted-only upstream response never wipes the global ref index; refreshes write only real changes and are scoped per upstream. | H | `pkg/db/src/domains/global-ref-index.ts` `putAll` | real-PG | `pkg/db/tests/user-token-store.test.ts` :: "**an empty upstream full set never clears the table**: a suspicious empty response is a no-op" (anchor; break-check to do) |
| price.platforms | The hourly platforms job resolves chain keys seen in the latest snapshots into display names, fetching the chain list at most once; a rerun makes no call. | L | `srv/sync/platforms.ts`, `srv/sync/reference.ts` | handler | — |
| price.defi-logos | The defi-logos job copies each protocol's logo from the latest snapshots' meta into the user's cache, with no outbound call. | L | `srv/sync/defi-logos.ts` | handler | — |
| price.coingecko.tiers | With no key CoinGecko is called on the free base at 10/min; a demo key adds its header and 80/min; a pro key switches to the pro base with only the pro header at 400/min; a base override wins for every tier. | M | `up/market/coingecko/upstream.ts` | unit | — |
| price.coingecko.retry | A CoinGecko request retries once on 5xx, honours a Retry-After within its cap, gives up at once beyond the cap or on 401, and retries only the failed page or endpoint. | M | `up/market/coingecko/*` | unit | — |
| price.catalogue.top-n | The top-N catalogue is fetched page by page, stops at a short page, keeps the first (higher-ranked) copy of a coin repeated across pages, and doesn't refill after dedupe. | L | `up/market/coingecko/token.ts` `fetchMarkets` | unit | — |
| fx.history | Historical fiat rates (for fiat manual holdings and history in a display currency) are derived per day from BTC/USD ÷ BTC/currency, stored globally, backfilled in budgeted windows, and never refetched once stored; reads never go to the network. | M | `pkg/oracle/entry/src/fx.ts` `rateSeries` / `fillDaily` | unit | — |

## 9. Assistant (22)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| ai.dormant | With no model key the assistant is dormant: nothing runs and the page says to add a key. | M | `srv/assistant/readiness.ts`, `rt/_authed/-assistant/index.tsx` | unit | — |
| ai.readiness | With keys but no default it asks to choose a model; a default whose provider has no key asks for that key. | M | `srv/assistant/readiness.ts` `readinessOf` | unit | — |
| ai.key.checked | Saving a key checks it with the provider: a refused key is not stored and the provider's reason is shown; an unreachable provider stores it marked unchecked. | H | `srv/assistant/keys.ts` `handleSaveModelKey` | handler | `t/server/assistant/assistant.cases.ts` :: "stores a key it could not check while the provider is down, marked unchecked"; `t/server/assistant/assistant.cases.ts` :: "does not store a key the provider refuses, and lists models from the cache until asked" |
| ai.key.sealed | A model key is stored sealed with `SECRETS_KEY` and is only ever returned as set/unset + last 4. | H | `srv/assistant/keys.ts`, `model-keys.ts` | handler | `t/server/assistant/assistant.cases.ts` :: "are stored sealed, shown only as set + last 4, and never logged" |
| ai.key.untraced | Requests to model providers are not traced, so the key never lands in a span. | H | `pkg/bot-effect-ai/src/models.ts` `traced()`, `brain.ts` (`withTracerEnabled(false)`); `srv/assistant/http.ts` `withProviderHttp` is a second guard | unit | `pkg/bot-effect-ai/tests/models.test.ts` :: "leaves no %s key, header or address in logs, spans or results" |
| ai.key.undecryptable | A stored key that no longer opens counts as no key (no crash). | M | `srv/assistant/model-keys.ts` | handler | — |
| ai.key.remove | Removing a key deletes it; models from that provider are no longer usable. | M | `srv/assistant/keys.ts` | handler | — |
| ai.models.list | Models are listed per key (cached per key set, refreshable); a provider error is shown per provider. | M | `srv/assistant/models.ts` | handler | — |
| ai.default-model | Only a model the owner's keys can list may become the default; anything else is refused. | M | `srv/assistant/models.ts` `handleSetDefaultModel` | handler | — |
| ai.send | Sending a message (1..max chars) queues it, wakes the assistant and the reply appears in the conversation; a per-message model can be chosen. | H | `srv/assistant/conversation.ts` `handleSendMessage`, `rt/_authed/-assistant/conversation.tsx`, `composer.tsx` | scenario | `t/server/assistant/assistant.cases.ts` :: "runs on the default model when it wakes itself, and on the picked model for a message"; `t/server/assistant/assistant.cases.ts` :: "refuses a blank message and a model that is not a model reference" |
| ai.read-no-wake | Reading the conversation or timeline never creates or wakes an assistant. | M | `srv/assistant/conversation.ts`, `state.ts` | handler | — |
| ai.tools.own-data | Assistant tools (overview, holdings, history, token price) return the owner's own data with the same numbers the home page shows, without credentials or logos. | H | `srv/assistant/folio-tools.ts`, `portfolio-read.ts`, `tool-output.ts` | handler | `t/server/assistant/assistant.cases.ts` :: "leaves archived accounts out, as the home page does"; `t/server/assistant/assistant.cases.ts` :: "reads only its owner's portfolio" (valuation-mode wiring: open) |
| ai.tools.read-only | No assistant tool can change Folio data. | H | `srv/assistant/folio-tools.ts` | handler | `t/server/assistant/assistant.cases.ts` :: "no tool it is offered changes the owner's Folio data" |
| ai.isolation | One user's assistant can't read or write another user's assistant rows. | H | `srv/assistant/store.ts` | handler | `t/server/assistant/kernel-on-postgres.cases.ts` :: "keeps each owner's events, memory and messages apart in one host"; `pkg/db/tests/assistant.test.ts` :: "are per user: another user's rows are invisible" |
| ai.approval | A proposed goal change shows an approval card (proceeds at a time unless declined, or waits until expiry); approve/decline is delivered. | M | `srv/assistant/conversation.ts` `handleAnswerApproval`, `rt/_authed/-assistant/approval-card.tsx` | handler | — |
| ai.pause-resume | Owner pause holds until resume; a pause caused by model access failing lifts once a key/default is fixed. | M | `srv/assistant/conversation.ts`, `state.ts` `resumeIfStalled` | handler | — |
| ai.budget | Past 200k tokens a day the assistant slows; past 1.5× it stops until local midnight; settings shows tokens used today. | M | `srv/assistant/capabilities.ts`, `settings.ts` `handleGetAssistantStatus`, `pkg/bot` budget | handler | — |
| ai.timezone-currency | The owner's time zone must be a valid IANA zone; time zone and report currency are stored and used by zoned capabilities. | L | `srv/assistant/settings.ts`, `capabilities.ts` `ZoneBook` | handler | — |
| ai.host.tick | One host per process ticks every user's assistant, and stops on shutdown. | M | `srv/platform/assistant.ts`, `srv/assistant/host.ts`, `srv/platform/process.ts` | unit | — |
| ai.thread.display | The conversation shows the owner's letters on their side, marks messages the assistant sent on its own, shows system notices as the system, flags letters that will never be answered, and dates older messages. | L | `rt/_authed/-assistant/conversation.tsx` | component | — |
| ai.shutdown-cuts-run | Stopping the process interrupts a model call in flight; its event stays claimed and the attempt is counted, so it is retried, not lost or run twice. | M | `srv/platform/assistant.ts` `stopAssistant` | handler | — |
| ai.provider-origin | A deployment's own provider base URL (`ANTHROPIC_BASE_URL`, …) is used for key checks and model listing. | L | `srv/assistant/models.ts`, `model-keys.ts` | handler | — |

## 10. Settings, preferences, i18n (14)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| set.valuation | "Use market source price for all holdings" switches self-first ↔ source-first: current values change, history stays frozen. | H | `srv/settings/valuation.ts`, `rt/_authed/-settings/valuation-card.tsx`, `core/portfolio.ts` (`deriveLiveAccountTotals`, `buildOverview` holding rows and one more site must agree) | scenario | `t/overview-model.test.ts` :: "valuation mode: self-first keeps the holding's own price, source-first takes the market's, in rows and total alike" ("history stays frozen": open) |
| set.hide-balances | "Hide balances" is saved server-side and blurs every money amount and quantity; tapping reveals until the window loses focus/goes background or is idle; on a cold start it fails closed (hidden) until known. | H | `srv/settings/privacy.ts`, `hk/use-balance-privacy.tsx`, `cmp/sensitive.tsx` | component | `t/server/settings/valuation.cases.ts` :: "hide balances is saved and read back, on and off, leaving the valuation mode alone"; `t/use-balance-privacy.test.tsx` :: "one click reveals; the window losing focus hides again" |
| set.hide-balances.save-fail | A failed save shows an error toast and the toggle reverts. | L | `rt/_authed/-settings/appearance-card.tsx` | component | — |
| set.currency | Changing the display currency (per device) changes every money figure on all five pages. | H | `cmp/currency-switcher.tsx`, `hk/use-prefer-currency.ts` | component | `t/perp-positions.test.tsx` :: "money follows the display currency; ratios do not" (all five pages: e2e needed) |
| set.number-format | Amounts and quantities are formatted per locale and currency (BTC/ETH units, small values not shown as 0). | M | `core/format-number.ts` | unit | — |
| set.language | UI language is English or Chinese; default from the browser (zh* → zh); every English key has a Chinese one. | L | `core/locale.ts`, `lib/i18n/*` | unit | — |
| set.theme | Theme is light / dark / system and persists per device. | L | `hk/use-theme.ts`, `rt/_authed/-settings/appearance-card.tsx` | component | — |
| set.provider-keys | Settings shows, for each upstream's required deployment key, configured or not — booleans only, never values. | M | `srv/settings/provider-keys.ts`, `up/deployment-keys.ts` | handler | — |
| set.update-check | Settings shows the version; "check for updates" reports latest or offers update; a new release is offered once per version. | L | `lib/pwa/service-worker.ts`, `lib/pwa/version.ts` | unit | — |
| set.import-warns-merge | Importing when the user already has data (archived included) first asks to confirm a merge. | L | `srv/settings/data-stats.ts`, `rt/_authed/-settings/data-card.tsx` | component | — |
| set.user-identity | The settings user card shows the name with email, or falls back to the email with "Self-hosted", or "?" if both are missing. | L | `rt/_authed/-settings/user-card.tsx` `userIdentity` | unit | — |
| set.device-prefs-sync | Per-device preferences (theme, language, currency, assistant model pick) follow changes made in other tabs, fall back to the default on cleared or blocked storage, and render the server value on the first (SSR) frame. | L | `hk/stored-preference.ts` | component | — |
| ui.toast.lifecycle | A loading toast stays until it is replaced in place by its id (success/error). A toast with a duration of 0 or Infinity never auto-dismisses. Action and description pass through (the "Update available → Update" toast). Dismiss removes only that toast. | L | `pkg/ui/src/components/motion/toast-store.ts` | unit | — |
| ui.media-query | Viewport-dependent layout reads `false` on first render and switches to the real match after mount; a browser without `matchMedia` stays on the default layout without crashing. | L | `pkg/ui/src/lib/hooks/use-media-query.ts` | component | — |

## 11. Backup (17)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| bak.export.content | Export downloads an NDJSON file starting with a version meta line and containing tokens, portfolios, accounts, memberships, tags, account-tag links, snapshots (with balances), manual activities, pins and settings. | H | `routes/api/export.ts`, `srv/io/export-stream.ts`, `srv/io/sections.ts` | handler | `t/server/io/roundtrip.cases.ts` :: "into a fresh user: every section stores the same values as the source" |
| bak.export.no-secrets | The export contains no secret field and only masked semi fields; public fields are in clear. | H | `srv/io/sections.ts` (account export via `safeView`) | handler | `t/server/io/roundtrip.cases.ts` :: "the file holds no secret: neither the sealed secret nor the full semi key" |
| bak.export.bad-creds | An account with unreadable creds still exports (without creds); export never fails because of one bad row. | M | `srv/io/sections.ts` | handler | — |
| bak.export.own-only | Export contains only the signed-in user's data. | H | `routes/api/export.ts`, `srv/runtime.ts` `runForUser` | handler | `t/server/io/roundtrip.cases.ts` :: "into a fresh user: every section stores the same values as the source"; `t/server/routes/api.cases.ts` :: "returns an NDJSON attachment containing only the caller's accounts" |
| bak.roundtrip | Export then import into an empty user reproduces accounts, portfolios (the file's default becomes the default), memberships, tags, snapshots, manual ledger, pins and settings, so totals and history match the original. | H | `srv/io/*`, `pkg/db/src/domains/transfer.ts` | scenario | `t/server/io/roundtrip.cases.ts` :: "into a fresh user: every section stores the same values as the source" |
| bak.import.idempotent | Importing the same file twice adds nothing the second time; two different files merge. | H | `srv/io/sections.ts`, `transfer.ts` (find-or-create) | handler | `t/server/io/roundtrip.cases.ts` :: "idempotent: importing the same file three times stores what one import does" |
| bak.import.existing-stays | An account that already exists is matched, not moved to the file's portfolio. | M | `srv/io/sections.ts` `portfolioMember` | handler | — |
| bak.import.needs-creds | Imported exchange accounts arrive needing their secrets re-entered, with the masked key shown as a hint. | H | `srv/io/sections.ts` account import (`SEMI_PREFIX`) | handler | `t/server/io/import-records.cases.ts` :: "creds: public kept, the masked semi key stored as a placeholder, anything else dropped" |
| bak.import.meta-required | A file whose first record isn't the meta line, or whose version is too old / unsupported, is refused (400) with a readable message. | M | `srv/io/import.ts` `checkVersion` | handler | — |
| bak.import.bad-record | An invalid record is refused (400) naming the line and section, without echoing values from the file. | M | `srv/io/import.ts`, `records.ts` `describeIssue` | handler | — |
| bak.import.unknown-type | Records of an unknown type are skipped, so a newer file restores what this version understands. | L | `srv/io/import.ts` | handler | — |
| bak.import.size | An upload declared over 64 MB is refused (413) before reading; one exceeding it while streaming, or a line over 1 MB, is cut off with 413. | M | `routes/api/import.ts`, `srv/io/import-data.ts` | handler | — |
| bak.import.dangling | Balances whose token isn't in the file, activities without their account/token, cross-portfolio tag links and pins over the cap are skipped, not errors. | M | `srv/io/sections.ts` | handler | — |
| bak.import.old-dates | Old backups with activity dates that would now fail the "no future date" rule still restore. | L | `srv/io/sections.ts` (no `OccurredAt` gate) | handler | — |
| bak.import.partial ? | An import that fails part-way keeps the records already applied (no whole-file transaction); re-importing the file completes it without duplicates. | M | `srv/io/import-data.ts` | handler | — |
| bak.import.counts | A successful import reports counts per section and the UI shows them. | L | `routes/api/import.ts`, `rt/_authed/-settings/data-card.tsx` | component | — |
| bak.import.older-versions | A v3 export imports exactly as the v3 build stored it, and importing it twice adds nothing. | M | `srv/io/import.ts`, `srv/io/sections.ts` | handler | `t/server/io/import-v3.cases.ts` :: "a second import stores nothing more" (second half only) |

## 12. Security & privacy (21)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| sec.creds.never-out | No server fn, API route, export, assistant tool or log ever returns a secret field (plaintext or ciphertext); semi fields leave only masked. Assistant tools carry no account creds at all (only totals and counts). | H | `srv/creds.ts`, `srv/accounts/list.ts`, `srv/io/sections.ts`, `srv/assistant/tool-output.ts` | handler | `t/server/io/roundtrip.cases.ts` :: "the file holds no secret: neither the sealed secret nor the full semi key"; `t/server/accounts/list.cases.ts` :: "secret fields never returned, semi fields masked" |
| sec.creds.decrypt-at-fetch | Secrets are decrypted only inside a sync fetch or a liveness probe. | M | `srv/sync/deps.ts` `fetchViaConnector`, `srv/accounts/credentials.ts` | unit | — |
| sec.read-only | No connector asks for a private key or seed; on-chain accounts store only addresses / xpubs; the exchange form asks for a read-only key. | H | `cn/*` creds | unit | `pkg/connectors/entry/tests/registry.test.ts` :: "no connector asks for a private key or seed; on-chain and perp DEX accounts take only public fields" |
| sec.logs-safe | Logs carry account id / connector / codes / counts, never creds, addresses, job payload values or import file values. | H | `pkg/sync/src/account.ts`, `srv/jobs/registry.ts` `decodeJob`, `srv/io/import.ts` | unit | `pkg/sync/tests/orchestrator.test.ts` :: "success logs info, missing creds warning, failure error; fields carry only safe keys"; `t/job-registry.test.ts` :: "the error names the path and the issue kind" |
| sec.http-spans-allowlist | Outbound HTTP spans record only allow-listed URL parts and headers (no auth headers or keyed query strings). | H | `srv/tracing.ts`, `up/runtime/http-client.ts` | unit | `upt/contract/contract.ts` :: "no secret reaches a span, a log line or an error" (run per upstream) |
| sec.not-yours | Any id belonging to another user behaves as missing (NotFound, empty, or a silent no-op) for accounts, portfolios, tags, pins, activities, tokens, sync rounds and histories — never revealing or changing their data. | H | `pkg/db/src/domains/ownership.ts`, all user-scoped ops | handler | `pkg/db/tests/portfolios.test.ts` :: "foreign ownership: touching another user's account / Tag is rejected"; `pkg/db/tests/sync-rounds.test.ts` :: "isolated per user: B opening a round leaves A's key alone" |
| sec.history-foreign-id | Account / token value history asked for a foreign account or token id returns nothing. | H | `srv/accounts/history.ts`, `srv/holdings/history.ts` | handler | `pkg/db/tests/queries.test.ts` :: "never leaks another user's data"; `t/server/portfolio/token-history.cases.ts` :: "other users' snapshots stay out of my curve" |
| sec.outbound-guard | Requests to user-chosen destinations (custom source, logos) refuse private, loopback, link-local, CGNAT and unique-local addresses after DNS and on every redirect; a name mixing public and private answers is refused; `OUTBOUND_ALLOW_PRIVATE_HOSTS` opts hosts in. | H | `srv/platform/outbound.ts`, `up/runtime/outbound-guard.ts`; wired in `up/runtime/define.ts` (`guardAddresses`), `up/runtime/http.ts` (dispatcher), `srv/logos/serve.ts` | unit | `upt/balance/custom/upstream.test.ts` :: "every request goes through the private-address guard, with the deployment's allowlist"; `t/logo-server.test.ts` :: "the origin fetch goes through the private-address guard" |
| sec.logos.proxied | The client never loads a third-party image: every logo URL is `/api/logo/...` (manual/custom use inline data URIs). | M | `core/logo.ts`, `srv/connectors/registry.ts` catalog | unit | — |
| sec.logos.raster-only | The logo proxy passes only raster images; SVG/HTML are served as `application/octet-stream` with `nosniff`. | H | `srv/logos/serve.ts` | unit | `t/logo-server.test.ts` :: "upstream non-raster image (svg/html): downgraded to octet-stream + nosniff (blocks inline execution on our origin)" |
| sec.logos.token-private | Token logos are per-user (private cache) and an anonymous request gets the same 404 as an unknown id. | M | `routes/api/logo/token/$id.ts`, `srv/logos/token.ts` | handler | — |
| sec.logos.failure-caching | A missing logo is cached briefly (404, 1 h); an upstream failure returns 502 no-store; good bytes are cached per process. | L | `srv/logos/serve.ts`, `byte-cache.ts` | unit | — |
| sec.no-shared-cache | Every app response without its own cache-control is sent `no-store` + `Vary: Cookie`, so a proxy can't serve one user's page to another. | H | `srv/entry/cache-headers.ts`, `srv/entry/serve.ts` | unit | `t/server/process-entry.test.ts` :: "response without a cache policy -> adds private, no-store and Vary: cookie, body and status untouched" |
| sec.persisted-cache-per-user | A different login on the same browser never restores the previous user's cached portfolio; old-build caches are discarded; records over 7 days are dropped. | H | `q/persist.ts` | unit | `t/query-persist.test.ts` :: "a record older than 7 days is not restored; one just inside is" |
| sec.lock-unmounts | Locking removes page content from the DOM (not an overlay). | M | `cmp/lock-screen.tsx` | component | — |
| sec.sensitive-everywhere | Every money amount and quantity on every page renders through `<Sensitive>`, so "hide balances" leaves none visible. | H | `cmp/sensitive.tsx` and all money renderers (`cmp/amount-ticker.tsx`, holdings, hero, accounts, insights) | component | `t/portfolio-hero-trend.test.tsx` :: "net worth, 24h change and best/worst amounts are all masked; no dollar amount stays readable" (account and manual drawers: open) |
| sec.secrets-key-format | `SECRETS_KEY` must be base64 of 32 bytes or the app refuses to start; errors never print the value. | H | `srv/platform/config.ts` | unit | `t/platform-config.test.ts` :: "%s malformed (%s) is reported by name" |
| sec.static-traversal | The static server serves only GET/HEAD; never shadows app paths (`/api`, `/_serverFn`); a path cannot climb out of the client directory. | H | `srv/platform/static-files.ts` | unit | `t/static-files.test.ts` :: "a path cannot climb out of the client directory" (anchor; break-check to do) |
| sec.sw-no-api-cache | The service worker never caches `/api`, non-GET or cross-origin requests; it caches only content-hashed `/assets` whose content type matches (HTML served as JS is never cached). | H | `public/sw.js` `swRoute`, `isCacheableAsset` | unit | `t/sw-route.test.ts` :: "/api/*: network-only (data / auth, never cached)" (anchor; break-check to do) |
| sec.custom-own-domain | The custom source refuses the deployment's own domain (host of `BETTER_AUTH_URL`), and the form shows the reason. | H | `cn/custom.ts`, `srv/connectors/registry.ts` | handler | `t/server/connectors/registry.cases.ts` :: "the probe refuses the deployment's own domain" (anchor; break-check to do) |
| sec.client-errors | A failed server fn sends the browser only a message written for the user (InvalidInput, NotFound, upstream tag + path + status) or a generic "internal error (ref xxxxxxxx)"; the full cause is logged under that ref, never sent. `/api/import` answers 500 "import failed". | H | `srv/errors.ts`, `srv/runtime.ts` `runEffect`, `routes/api/import.ts` | handler | `t/server/runtime/client-errors.cases.ts` :: "a defect with a database error's text: the generic message and a ref, nothing else" (anchor; break-check to do) |

## 13. Operations: start-up, shutdown, jobs, schedules, health (35)

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| ops.config.validate | At start-up every config key is checked at once; any bad key stops start-up with one error naming each key and what it should hold, never the value. | H | `srv/platform/config.ts` `validateConfig`, `srv/platform/process.ts` | unit | `t/server/process-lifecycle.test.ts` :: "a bad configuration stops start-up before the database opens or anything listens" |
| ops.config.pglite-prod | A `pglite://` database URL is refused in production. | M | `srv/platform/config.ts` `pgliteRefusal` | unit | — |
| ops.migrations | Pending migrations are applied at start-up before the server listens. | H | `srv/platform/database.ts` `openDatabase` | real-PG | `t/platform-database.test.ts` :: "migrates the build's migration files on a separate untimed connection, closes it, then opens the pool" |
| ops.db.pooler ? | Behind a transaction pooler (`DATABASE_PREPARE=false`) the app works; a pooler refusing timeout parameters still lets it start. | M | `srv/platform/database.ts` | real-PG | — |
| ops.health | `/api/health` answers 200 `{status:"ok"}` when the database answers, 503 otherwise, without the reason in the body. | H | `routes/api/health.ts`, `srv/platform/health.ts` | handler | `t/server/routes/health.cases.ts` :: "503 when it does not, without saying why" |
| ops.static-files | Hashed assets are served long-cached; the shell and service worker are revalidated each load; a missing file with an extension is 404, never the HTML shell. | M | `srv/platform/static-files.ts` | unit | — |
| ops.shutdown.order | On SIGTERM/SIGINT the process stops listening (open requests get 10 s), stops schedules, the assistant and the worker (running job finishes or releases its claim), settles after-response work, closes the DB and exits 0 — all within 35 s. | H | `srv/platform/shutdown.ts`, `srv/platform/process.ts` | unit | `t/server/process-lifecycle.test.ts` :: "SIGTERM during catch-up: waits for it, skips the ref index check, stops in order, exits 0" |
| ops.shutdown.crash | An uncaught exception or unhandled rejection runs the same ordered stop and exits 1; a second signal or crash joins the running shutdown. | M | `srv/platform/shutdown.ts` `watchProcess` | unit | — |
| ops.shutdown.deadline | If shutdown overruns 35 s the process exits anyway. | M | `srv/platform/shutdown.ts` | unit | — |
| ops.start.no-block | Schedule catch-up and the ref-index check don't delay the server from listening. | M | `srv/platform/process.ts` `startBackground` | unit | — |
| ops.jobs.one-at-a-time | One in-process worker runs one job at a time; it wakes on enqueue and polls every 30 s to recover a missed wake or a DB outage. | M | `srv/jobs/worker.ts` | unit | — |
| ops.jobs.retry-bury | A failing job retries with backoff (30 s, 60 s, 120 s) up to 4 attempts, then is buried with its reason after its give-up step runs. | H | `srv/jobs/runner.ts`, `srv/jobs/constants.ts` | unit | `t/server/sync/job-runner.cases.ts` :: "each failure schedules the next at 30s, 60s, 120s; the fourth failure: give-up, then buried with its reason and no longer claimed" |
| ops.jobs.died-mid-run | A job whose final attempt never finished (process died) is buried without running again. | M | `srv/jobs/runner.ts` | unit | — |
| ops.jobs.timeout | A job past its timeout is cut off and treated as an unfinished attempt; long kinds extend their lease so they aren't claimed twice. | M | `srv/jobs/runner.ts` | unit | — |
| ops.jobs.unknown-dropped | A stored job of unknown kind or invalid payload is dropped (logged without values), not retried. | L | `srv/jobs/registry.ts` `resolveJob`, `runner.ts` | unit | — |
| ops.jobs.prune-dead | Dead jobs older than 7 days are deleted daily at 04:15 UTC. | L | `srv/schedules/list.ts` `pruneDeadJobs` | handler | — |
| ops.schedules.catch-up | A tick is recorded only after its run succeeds (a failed run retries with backoff); ticks missed while down collapse into one run at start; a never-seen schedule runs once at start. | M | `srv/platform/scheduler.ts`, `srv/schedules/ticks.ts` | unit | — |
| ops.schedules.daily | At 23:00 UTC the ref-index job and each user's prune-notes and catalogue jobs are queued. | M | `srv/schedules/list.ts` `fanOutDaily` | handler | — |
| ops.data-version | Every write to a user-owned table bumps that user's data version (assistant tables excluded); the client polls it and refetches only the keys mapped to that change. | H | `pkg/db` data-version triggers, `q/data-version.ts`, `q/refresh.ts` | real-PG | `t/data-version-watch.test.tsx` :: "version changed → data queries invalidated, mounted ones refetch at once"; `pkg/db/tests/data-version.test.ts` :: "the triggers are exactly the COVERED set" |
| ops.refresh-map | Each mutation refreshes every screen whose data it changed (e.g. adding an account updates totals, list and sync pill). | M | `q/refresh.ts` `REFRESH_MAP`, mutation call sites | component | — |
| ops.advisory-lock | One user's concurrent writes are serialised (no duplicate same-hour snapshot, no portfolio left without a default). | M | `pkg/db/src/database.ts` (advisory lock) | real-PG | — |
| ops.after-response.failure | Work handed to `afterResponse` that fails is logged with its message and never becomes an unhandled rejection (which would crash the process via `watchProcess`); shutdown waits for it. | M | `srv/platform/after-response.ts` | unit | — |
| ops.logs-forwarded | Effect logs reach LogTape once each, at their own level, under their category, with annotations as properties. | M | `srv/effect-log.ts` | unit | — |
| ops.log-level | An unknown `LOG_LEVEL` falls back to info and reports the ignored value. | L | `srv/entry/log-level.ts` | unit | — |
| ops.memory-cache | Process caches (logo bytes, model lists, token search) are TTL- and byte-bounded with LRU eviction; an entry over the budget is not kept. | M | `srv/platform/memory-cache.ts`, `srv/logos/byte-cache.ts` | unit | — |
| ops.error-log-cause | A failing server fn's error carries its Effect cause into the log; a frozen error never crashes the error path. | L | `srv/errors.ts` `withPrettyCause` | unit | — |
| ops.pwa-installable | The manifest has the installability fields (start_url, scope, standalone, colours) and 192/512/maskable icons. | L | `public/manifest.json` | unit | — |
| ops.stale-build-reload | A page that fails to load chunks after a deploy reloads itself when a newer build is live, and does not reload-loop when the server is just unreachable. | M | `lib/pwa/service-worker.ts` `reloadIfOutdated`, `rt/_authed.tsx` | component | — |
| ops.process-runtime | The service graph (pool, rate budgets, reference caches) is built once per process; concurrent and interleaved requests of different users each see only their own rows. | H | `srv/runtime.ts` | handler | `t/server/runtime/service-graph.cases.ts` :: "two users hit the same handler concurrently (20 interleaved) -> each sees only their rows" (anchor; break-check to do) |
| ops.background-on-request | The first request starts the database, worker and schedules; the build's prerender does not. | M | `src/server.ts`, `srv/platform/process.ts` `ensureBackground` | unit | — |
| ops.timing-log | Every server fn logs one info line with handler name, userId and duration, never its input. | L | `srv/runtime.ts`, `srv/server-fn.ts` | unit | — |
| ops.trace-tree | At `LOG_LEVEL=debug` each request logs one span tree (handler → domain op → db query); at info none is logged, yet error stacks still name the outer handler. | L | `srv/tracing.ts` | unit | — |
| ops.json-transport | Server fns answered via `runEffectJson` return an `application/json` Response that decodes to the handler's value; a failure is thrown, never a 200. | L | `srv/runtime.ts` `runEffectJson`, `core/json-response.ts` | unit | — |
| ops.reads-bounded | Page-load reads (latest / 24h-ago snapshot per account, 30d/1y/all history windows) read one snapshot row per account through the index, however much history exists. | M | `pkg/db/src/domains/snapshots.ts`, `history-minmax.ts`, `account_daily_totals` | real-PG | — |
| ops.user-cache.whole-writes | A batch of large precomputed values (≈2 MB of overview JSON) written to `user_cache` lands whole; no key is silently lost. | M | `pkg/db/src/domains/cache.ts` `putMany` | real-PG | — |

## 14. Assistant kernel (18)

Behaviour of the `@folio/bot` kernel and the `@folio/bot-effect-ai` brain, as the owner sees it. The app's wiring of them is section 9.

| id | promise | impact | where | layer | protected by |
|---|---|---|---|---|---|
| ai.kernel.first-run | A new assistant runs once unasked, introduces itself, and asks for goals only if none are confirmed; its first words reach the owner as one unprompted message. | M | `pkg/bot` kernel | unit | — |
| ai.kernel.schedule | The assistant wakes at the time (delay or absolute time) it set, with its note, never before. It is refused a time with no clock or with both or neither form. Missed wake-ups run once on restart, knowing they are late. A run that set nothing gets a system wake-up (never goes dark). It can't wake itself in a tight loop or flood itself. It can cancel a wake-up. | M | `pkg/bot` schedule capability | unit | — |
| ai.kernel.exactly-once | An inbound event delivered twice runs once. A failed send is retried without re-running the brain and given up after a limit. A send whose outcome is unknown is never replayed, even after restart. | H | `pkg/bot` kernel outbox | unit | `pkg/bot/tests/kernel.test.ts` :: "runs once for an inbound event delivered twice"; `pkg/bot/tests/kernel.test.ts` :: "never replays a send whose outcome is unknown, even after a restart" (anchor; break-check to do) |
| ai.kernel.recovery | A failed run is retried with backoff and leaves no trace to repeat. A poison event is buried with one notice. A fatal failure is not retried. A run cut by restart counts as a failed attempt. A run past its time limit is ended. Lost model access pauses the assistant and says so once. | M | `pkg/bot` kernel | unit | — |
| ai.kernel.serial | Runs never overlap. The owner's messages go ahead of the assistant's own work. Messages that piled up in one thread go to one run. A full inbox refuses more events. | M | `pkg/bot` kernel | unit | — |
| ai.kernel.provenance | A run started by outside data gets only tools that did not close themselves (or only outside-open tools when the host closes the default). What it writes or says is marked "outside" and never replied to. Its notes carry an outside label until the assistant rewrites them itself. Approvals it asks for always need an explicit yes. | H | `pkg/bot` kernel, memory, conversation, approval | unit | `pkg/bot/tests/kernel.test.ts` :: "marks what an outside-started run wrote and said as outside, and never replies to it"; `pkg/bot/tests/goals.test.ts` :: "never changes its goals by itself on a proposal that outside data started" (anchor; break-check to do) |
| ai.kernel.owner-control | The owner can see and cancel pending work, stop a run in progress (not retried), reset memory, export everything and delete everything. | M | `pkg/bot` kernel | unit | — |
| ai.kernel.record | Every run, silent ones included, is logged with what it did. A run's tool calls are capped. Each run leaves a summary for the next, written by the system when the run failed or left none. | L | `pkg/bot` kernel, lifecycle | unit | — |
| ai.quiet-hours | At night (owner's zone, also ranges that don't cross midnight) wake-ups still run and owner messages are answered at once. Unprompted messages are held until morning, except urgent ones and system notices. Unprompted messages past a daily cap are dropped (urgent ones count but are never dropped). | M | `pkg/bot` quiet-hours capability | unit | — |
| ai.budget.details | The daily budget resets at local midnight in the owner's zone. Every run of the day counts, failed runs included. Past the budget the owner is still answered by the system without tokens. Past the soft budget wake-ups are paced to one per interval. Past the hard limit the assistant only says so until the next local day. A damaged budget record reads as nothing spent. | M | `pkg/bot` budget capability | unit | — |
| ai.goals | Goals are the owner's: set directly by the owner, never by others. The assistant can only propose, and a proposal is adopted on approval (or after a notice period, unless the owner says no). Every earlier version is kept. A proposal started by outside data never adopts itself. Goals over the length cap are refused. | M | `pkg/bot` goals capability | unit | — |
| ai.memory | Notes persist across restarts and runs. Pinned notes show in full, others by name. Notes are searchable. Length, count and pinned-size caps are refused with advice. The owner can restore any earlier version, even of a deleted note. | M | `pkg/bot` memory capability | unit | — |
| ai.memory.dreaming | When enough has happened and the assistant is idle, a silent, tool-less pass tidies memory. Passes that lose too much, break a cap, touch outside-data notes or aren't the requested JSON are refused and retried. One step undoes a pass exactly. | L | `pkg/bot` dreaming capability | unit | — |
| ai.conversation.context | Each run sees the recent exchange word for word (newest kept when it doesn't fit, threads kept apart, outside letters never quoted). Older talk is searchable with a capped result. The run sees which of its own messages haven't been delivered yet, can't say the same thing twice in a run, and can't send nothing. | M | `pkg/bot` conversation capability | unit | — |
| ai.model-pick | A per-message model pick is used for that run only. The model that answered is recorded. Wake-ups run on the default. A pick whose provider has no key pauses with an actionable reason instead of falling back. A pick naming no model drops the message without a call. | M | `pkg/bot` kernel, `pkg/bot-effect-ai` resolution | unit | — |
| ai.brain.limits | A run stops at its model-call or token limit with what it has (and says so). The output cap never asks for more than the limit leaves or less than the provider accepts. A model that never calls `finish` is asked once more, then falls back to its text. A failing tool is shown to the model as an error, but a failing store fails the run as retryable. | M | `pkg/bot-effect-ai` brain | unit | — |
| ai.brain.provider-errors | Provider failures reach the kernel as a closed set: a bad key or missing model pauses the assistant naming the model to replace, rate-limit/overload/unreachable are retryable, and a 200 that is no reply is classified per provider. Stopping a run aborts the provider request. OpenAI conversations are sent with `store: false`. | M | `pkg/bot-effect-ai` brain | unit | — |
| ai.store.semantics | The assistant's store keeps the kernel's semantics: an event id is inserted once (the first write wins); every document version is kept, including deleted ones; runs are listed newest first; a batch is all or nothing; "forget" clears the conversation but keeps settings and keys. | M | `pkg/db/src/domains/assistant.ts` | real-PG | — |

---

## Totals

"H with a test" counts H rows whose `protected by` names a test (a bracketed note may still leave part
of the promise open; see Open items).

| area | points | H | M | L | H with a test |
|---|---|---|---|---|---|
| 1 Sign-in & lock | 24 | 13 | 7 | 4 | 12 |
| 2 Accounts | 41 | 15 | 19 | 7 | 15 |
| 3 Sync & background | 31 | 7 | 17 | 7 | 7 |
| 4 Sources | 27 | 16 | 8 | 3 | 16 |
| 5 Views & money maths | 44 | 12 | 19 | 13 | 12 |
| 6 Manual ledger | 26 | 16 | 8 | 2 | 16 |
| 7 Portfolios, tags, pins | 21 | 2 | 12 | 7 | 2 |
| 8 Prices, tokens, FX | 31 | 8 | 14 | 9 | 8 |
| 9 Assistant | 22 | 7 | 12 | 3 | 7 |
| 10 Settings, i18n | 14 | 3 | 2 | 9 | 3 |
| 11 Backup | 17 | 6 | 8 | 3 | 6 |
| 12 Security & privacy | 21 | 16 | 4 | 1 | 16 |
| 13 Operations | 35 | 7 | 20 | 8 | 7 |
| 14 Assistant kernel | 18 | 2 | 14 | 2 | 2 |
| **total** | **372** | **130** | **164** | **78** | **129** |

## Where intended behaviour was least clear

- **Import atomicity** (`bak.import.partial ?`): the file is applied line by line with no
  whole-file transaction; whether a half-applied import is intended or tolerated is not stated.
- **Foreign ids**: some ops fail `NotFound` (credentials, sync, portfolios, manual), others are
  silent no-ops (rename, archive, remove account, delete pin, tag ops). CLAUDE.md says "NotFound
  covers not yours"; which of the two each op should do is not written down.
- **Platform from the ref** (`src.platform-from-provider`): CLAUDE.md says `platform` comes from the
  provider, never from the ref, but `pkg/sync/src/platform.ts` `platformOf` takes it from the token
  ref's namer (falling back to `connectorId`), and its tests pin that on purpose. Either the rule or
  the row needs rewording.
- **Manual history without a price** (`manual.history.price-at-t`): the server passes unit price 0,
  so a token with no priced activity and no daily prices draws at $0 in history while its live value
  is not 0. Whether that is intended is not stated.
- **Same-hour points**: two snapshots in one clock hour collapse into one chart point, so the hero
  says "The trend will appear once it's ready" although two data points exist (`core/history.ts`).
- **Upstream text in the sync panel**: a failed account's round message is the raw upstream text,
  which for Blockbook embeds the BTC address. Only the owner sees it, and the "never log addresses"
  rule is about logs.
- **`<Sensitive>` coverage** (`sec.sensitive-everywhere`): a rule in CLAUDE.md with no single
  enforcement point; the hero is checked, the account and manual drawers are not.
- **Session lifetime / rate limiting** depend on better-auth configuration; observable behaviour
  inferred from options, not from app code.
- **Zerion** is declared as a fallback provider but `selectProvider` picks Rabby; when Zerion is
  ever used was not clear.
- Resolved since the first pass: account / token histories with a foreign id return nothing
  (`sec.history-foreign-id`, checked at the db read; the web case for account history uses the
  default range and never reaches it); assistant kernel behaviour (budget, quiet hours, dreaming,
  schedule, goals) is now read from the `@folio/bot` tests (section 14), which also confirms
  `ai.budget`; logs carry no creds (`sec.logs-safe`; import does no logging).

## Open items

**H rows that still need an e2e test**
- `auth.guard.redirect`: signed in with a persisted cache, expire the session cookie and reload →
  lands on `/login` and the IndexedDB record is gone. No test forgets the cache on redirect.
- `lock.no-restore-while-locked`: the route's `locked: readLockFlag()` in `rt/_authed.tsx` can be
  dropped with nothing red. Lock, reload, check the IndexedDB record is gone and no portfolio data is
  in memory before unlock.
- `accounts.add.first-sync`: the modal and the poller are tested apart; nothing runs add → sync →
  holdings on screen.
- `set.currency`: the provider wiring in `_authed.tsx` that spans all five pages.
- Playwright specs exist but have not been run against these rows: `auth.signup.creates-and-signs-in`
  (browser flow), `auth.signin.ok` (real better-auth sign-in, `lock-screen.spec`),
  `auth.passkey.signin` (WebAuthn ceremony), `lock.reload-cannot-bypass` (real reload),
  `auth.guard.redirect` (`authed-shell.spec`, `lock-bypass.spec`).

**Rows left open**
- `ai.tools.own-data`: `srv/assistant/portfolio-read.ts` passing `"self-first"` instead of the
  owner's valuation mode turns nothing red (a test needs a cached market price).
- `set.valuation`: "history stays frozen" is not checked.
- `sec.sensitive-everywhere`: the day change in `account-detail-sheet.tsx` and the row values in
  `manual-tokens-panel.tsx` can be unmasked with nothing red.
- Parts not checked: the "Archived (n)" section (`accounts.list.portfolio-scoped`), the "Sealed
  <date>" label (`accounts.archive.out-of-totals`), the "read-only key" wording on the exchange form
  (`sec.read-only`), the client half of `pf.select.fallback`, the assistant composer UI (`ai.send`),
  the dev-only `migratePglite` path (`ops.migrations`).
- H rows added from the tests' side (`src.cex.no-price-not-zero`, `src.cex.signing`,
  `src.custom.config-rules`, `ref-index.empty-never-clears`, `sec.static-traversal`,
  `sec.sw-no-api-cache`, `sec.custom-own-domain`, `sec.client-errors`, `ops.process-runtime`,
  `ai.kernel.exactly-once`, `ai.kernel.provenance`): the anchor test is named, the break-check is
  still to do.
- Server tests cannot see the client's overview composition: `t/server/_kit/run.ts`
  `readOverviewAtoms` re-implements the window times, the archived filter and the pin narrowing, so
  only `t/portfolio-overview-hooks.test.tsx` catches a wiring bug there.

**Promises with no anchor test**
- `lock.idle.locks`: "activity in this tab postpones the lock". Only a check that a `mousemove`
  listener is added; if activity stopped refreshing `lastActive`, nothing would fail.
- `sync.auto.planning-fallback`: nothing reaches the `catchCause` in `startSyncRound`.
- `sync.round.vanished`: "dropped from N once the round is done" is not asserted; archived mid-round
  is pinned only at the layer (`list()`), not through a round.
- `pf.rename`: "a taken name is refused" has no handler case (`packages/db` not checked).
- `manual.delete.activity`: "flagged oversold in the list" is not asserted in the server cases (a
  core unit test may cover it; not checked).
- `manual.edit.oversell-rejects`: date order is checked only in the shared `runningOk`
  (`t/manual-batch.test.ts`), not by a handler case of its own.
- Stale picker prices (`srv/tokens/refresh-prices.ts`): no test checks the prices it returns; the
  only one left counts outbound calls (`tokens.refresh-dedupe`).
- `accounts.notes.shown`: the `Note` schema's rows / values / unit / icon branches are guarded only by
  the `@folio/connectors-basic` Note contract tests; notes failing `Note.safeParse` are dropped on
  read.

## Needs re-check

None. Every test named in `protected by` was found in the repository by its title; tests that the
second pass deleted or merged were replaced by the test it names as still protecting the promise.
