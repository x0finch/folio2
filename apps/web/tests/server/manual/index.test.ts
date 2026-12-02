// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./activity-create.cases";
import "./activity-remove.cases";
import "./activity-update.cases";
import "./create-account.cases";
import "./detail.cases";
import "./grid.cases";
import "./synthesized.cases";
import "./token-get-account.cases";
import "./token-remove.cases";
import "./write-path.cases";
