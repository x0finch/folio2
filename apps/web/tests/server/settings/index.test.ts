// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./currency.cases";
import "./data-stats.cases";
import "./data-version.cases";
import "./provider-keys.cases";
import "./token-list-fiat-options.cases";
import "./token-list.cases";
import "./token-price.cases";
import "./token-refresh-prices.cases";
import "./valuation.cases";
