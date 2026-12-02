---
name: testing
description: Use before writing, changing, reviewing or deleting any test in this repository, and before adding a mock, a fake or a test helper. Decides whether a test earns its place and where it goes.
---

# Testing in Folio

A test exists to catch one specific break. Every test here costs CI time on every push, so a test
that cannot catch a bug is a cost with no return. The hard rules stay in `CLAUDE.md` ("Tests");
this is how to decide what to write.

## Start from the promise

`docs/functional-points.md` lists what the product promises, one row per promise that can break on
its own, with the test that protects it. A test's job is to go red when one of those rows breaks.

- New behaviour: add its rows there, with the test that protects each (`protected by`).
- A test that maps to no row either protects a promise the inventory is missing (add the row) or
  protects nothing a user or operator would notice (don't write it).
- A row is verified by breaking the production line and watching its test go red, not by reading.

## Two questions before the test body

**1. What production change makes this test fail, and is that change a bug?**

- You cannot name one: there is no behaviour under test. Find the observable result (what was
  stored, what the screen shows, what was sent) and assert that, or write nothing.
- Only a deliberate decision can fail it (a constant's value, exact wording, private structure):
  it fires on redesign and sleeps through bugs. Test the behaviour the decision drives. Not
  "the retry limit is 4" but "the fourth failure buries the job and the fifth attempt never runs".
- The expected value comes from the code under test or its helpers: both sides move together, so
  it always passes. Write the expected value as a literal you checked by hand.

**2. Does it run the real thing?**

- Real by default: the real handler, the real `Database` on PGlite, the real job runner. The kits
  give you these (`apps/web/tests/server/_kit/`, `packages/db/tests/harness.ts`).
- Fake only what is slow or outside the process: upstream HTTP (`vi.spyOn(globalThis, "fetch")`
  with recorded fixtures), the clock (fake timers / `TestClock`), the model provider.
- Never assert on the fake itself. If removing the fake is the only thing that fails the
  assertion, the test checks the fake.
- A fake response carries every field the real one has, not only the fields this test reads.
- When the setup of fakes is longer than the test, use the real components instead.
- A method only tests call belongs in a test kit, never on production code.

## Before you finish: break it

For each behaviour you covered, change the production line (wrong constant, wrong branch, drop the
write, return empty, skip the validation) and run the test. It must go red. A change nothing
catches means the behaviour is unprotected or the test is a tautology. Restore the line.

This is cheap here: run one file, not the suite (`pnpm vitest run <file>` in the package).

## Where a test goes

- Pure logic (`lib/core`, parsers, formatters): a plain unit test with literal inputs and outputs.
  Parsers get golden tests against recorded fixtures.
- A handler or a job: a case in that resource's `*.cases.ts`, pulled in by the folder's
  `index.test.ts`. Each test file pays for its own migrated database and import graph, so add a
  case to an existing file before creating a new file.
- A user-visible flow across handlers: `apps/web/tests/server/scenarios.test.ts`, asserting what
  was stored, its values and what the screen shows.
- A component: `*.test.tsx`, queried by role and text the user sees.
- Browser e2e (`apps/web/e2e/`): only what needs a real browser and the built server (WebAuthn,
  service worker, navigation). It is the slowest job in CI; a flow that a scenario test can cover
  does not belong there.
- Concurrency (two writers, locks, pool behaviour): PGlite is single-connection and cannot show
  it. Put it in `@folio/db` tests, which CI also runs on a real server
  (`FOLIO_TEST_POSTGRES_URL`).

## What this repository does on purpose

- **Guard tests read source text, deliberately.** `tests/platform-seam.test.ts` (no Workers
  modules), `tests/server-fn-auth.test.ts` (every server fn has `requireAuth`), the table registry
  and `.env.example` checks each enforce a rule a reviewer would otherwise have to remember. Keep
  them, and add one when a rule has no other enforcement. Each needs a self-test or a
  break-it check that shows it can fail. This is the only kind of test that may grep source.
- **Coverage is a floor, not a goal.** CI fails under 80%. Never write a test to raise the number
  and never add an exclusion to raise it. If the floor fails, the uncovered lines are either
  behaviour that needs a real test or dead code that needs deleting.
- **Never assert wall-clock time or today's date.** A test that reads the clock pins it.

## Do not write

- A test of the framework or a library (the router calls the handler, drizzle inserts the row,
  beUI renders). Test the contract this code makes at its boundary: the query it emits, the row it
  stores, the payload it returns.
- A test of a constant, a getter, a constructor or a pass-through. Assert the first user-visible
  result that depends on it.
- A snapshot of a whole rendered tree or a whole response. Assert the fields that matter.
- A second test of a behaviour another test already pins. Extend the existing case.

## Deleting tests

A test is worth deleting when no realistic bug can fail it. Before deleting, name what it was
meant to catch and confirm another test catches it (break the line, see which tests go red). If
nothing else does and the behaviour matters, rewrite the test instead.

## Warning signs in review

- Setup and assertion read the same object.
- The test can only fail by throwing or by a missing selector.
- It fails on every intentional change and on no accidental one.
- Expected values are built by loops, builders or the code under test.
- Fake setup is more than half the test, or nobody can say why the fake is needed.
- It exists because a file was uncovered.
- A new test file was created for one case.
