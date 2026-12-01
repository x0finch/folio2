// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./account-tags.cases";
import "./attach.cases";
import "./create.cases";
import "./delete.cases";
import "./detach.cases";
import "./list.cases";
import "./rename.cases";
