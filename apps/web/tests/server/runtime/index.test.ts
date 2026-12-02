// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./client-errors.cases";
import "./json-response.cases";
import "./service-graph.cases";
import "./timing.cases";
import "./tracing.cases";
