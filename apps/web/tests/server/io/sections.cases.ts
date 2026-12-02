import { TABLE_BACKUP } from "@folio/db";
import { describe, expect, it } from "vitest";
import { SECTIONS } from "@/lib/server/io/sections";

describe("io/sections", () => {
  // A table classified as carried by a section must have that section in the registry, and no section may exist
  // without a table behind it: together with @folio/db's own check, a new user table can't be left out silently.
  describe("export sections and the table registry", () => {
    it("every section a table names is in the registry, and every registry section is named by a table", () => {
      const named = new Set(
        Object.values(TABLE_BACKUP).flatMap((c) => ("section" in c ? [c.section] : [])),
      );
      expect(new Set(SECTIONS.map((s) => s.type))).toEqual(named);
    });

    it("section types and count keys are unique", () => {
      expect(new Set(SECTIONS.map((s) => s.type)).size).toBe(SECTIONS.length);
      expect(new Set(SECTIONS.map((s) => s.count)).size).toBe(SECTIONS.length);
    });
  });
});
