// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./assistant.cases";
import "./channels.cases";
import "./files.cases";
import "./mcp.cases";
import "./kernel-on-postgres.cases";
import "./screens.cases";
