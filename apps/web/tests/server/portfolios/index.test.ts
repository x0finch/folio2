// Each vitest file gets its own database and re-evaluates the app's import graph, so the lever is fewer files:
// cases live one `.cases.ts` per handler and are pulled in here; each file's hooks are scoped to its own describe.
import "./create.cases";
import "./delete.cases";
import "./list.cases";
import "./memberships.cases";
import "./move-account.cases";
import "./rename.cases";
import "./set-default.cases";
import "./tab-pin-create.cases";
import "./tab-pin-delete.cases";
import "./tab-pin-update-target.cases";
import "./tag-account-tags.cases";
import "./tag-attach.cases";
import "./tag-create.cases";
import "./tag-delete.cases";
import "./tag-detach.cases";
import "./tag-list.cases";
import "./tag-rename.cases";
