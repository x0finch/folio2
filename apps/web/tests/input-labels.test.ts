import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { registry as connectorRegistry } from "@folio/connectors";
import { describe, expect, it } from "vitest";
import { messages } from "@/lib/i18n/messages";

// A refusal names its field in the reader's language: a credential by its `Inputs` label, any other
// input by its `Errors.fields` entry. A name without one shows the raw key and logs MISSING_MESSAGE.
const SERVER = join(import.meta.dirname, "../src/lib/server");

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });

/** Field names a refusal is raised on: `field: "x"` in an InvalidInput, `path: ["x"]` in a schema issue. */
const namedFields = (source: string): string[] =>
  [...source.matchAll(/\bfield: "(\w+)"|\bpath: \["(\w+)"\]/g)].map((m) => m[1] ?? m[2] ?? "");

describe("every input a refusal names has a label in both languages", () => {
  it("each connector credential's label and description is an `Inputs` entry", () => {
    const keys = [...connectorRegistry.values()].flatMap((manifest) =>
      manifest.account.creds.flatMap((field) => [field.label, ...(field.desc ? [field.desc] : [])]),
    );
    expect(keys).toContain("Tokens");
    for (const locale of ["en", "zh"] as const) {
      const inputs: Record<string, string> = messages[locale].Inputs;
      expect(keys.filter((key) => !(key in inputs))).toEqual([]);
    }
  });

  it("each field a server refusal names is an `Errors.fields` entry", () => {
    const fields = new Set(
      sourceFiles(SERVER).flatMap((f) => namedFields(readFileSync(f, "utf8"))),
    );
    expect(fields).toContain("amount");
    for (const locale of ["en", "zh"] as const) {
      const labels: Record<string, string> = messages[locale].Errors.fields;
      expect([...fields].filter((field) => !(field in labels))).toEqual([]);
    }
  });

  it("the scan finds both spellings", () => {
    expect(
      namedFields('new InvalidInput({ field: "label" }); ctx.addIssue({ path: ["fee"] })'),
    ).toEqual(["label", "fee"]);
  });
});
