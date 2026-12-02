// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./create.cases";
import "./credentials.cases";
import "./history.cases";
import "./list.cases";
import "./archive.cases";
import "./archive-seal.cases";
import "./remove.cases";
import "./rename.cases";
