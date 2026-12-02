// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./sweep.cases";
import "./round.cases";
import "./run.cases";
import "./consume.cases";
import "./prices.cases";
import "./daily-prices.cases";
import "./reference.cases";
import "./ref-index.cases";
import "./mint.cases";
import "./services-layer.cases";
import "./fan-out-users.cases";
import "./job-runner.cases";
