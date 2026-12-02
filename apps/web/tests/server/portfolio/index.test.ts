// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./account-holdings.cases";
import "./account-holdings-live.cases";
import "./endpoint-gain.cases";
import "./get-history.cases";
import "./overview.cases";
import "./scope.cases";
import "./snapshots.cases";
import "./tabs.cases";
import "./token-history.cases";
