// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./data-stats.cases";
import "./data-version.cases";
import "./provider-keys.cases";
import "./valuation.cases";
