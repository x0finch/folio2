import { z } from "zod";
import { NAME_MAX_LENGTH } from "@/lib/core/names";

/** A user-given name (account, portfolio, tag): trimmed, not blank, capped so no row breaks the layout. */
export const NameInput = z.string().trim().min(1).max(NAME_MAX_LENGTH);
