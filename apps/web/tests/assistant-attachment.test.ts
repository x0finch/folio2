import { pathProblem } from "@folio/bot/capabilities";
import { describe, expect, it } from "vitest";
import {
  ATTACHMENT_MAX_BYTES,
  attachmentName,
  attachmentProblem,
  uploadPathOf,
} from "@/lib/core/assistant-attachment";

describe("where an attached file is saved", () => {
  it("keeps the name the owner knows it by", () => {
    expect(uploadPathOf("trades.csv")).toBe("uploads/trades.csv");
    expect(uploadPathOf("交易记录 2026.csv")).toBe("uploads/交易记录_2026.csv");
    expect(attachmentName(uploadPathOf("trades.csv"))).toBe("trades.csv");
  });

  it("is a path the assistant's files accept, whatever the file was called", () => {
    for (const name of [
      ".env",
      "../../memory.md",
      "a/b\\c.txt",
      "  ",
      "...",
      `${"x".repeat(400)}.csv`,
    ])
      expect(pathProblem(uploadPathOf(name)), name).toBeUndefined();
    expect(uploadPathOf("../../memory.md")).toBe("uploads/_.._memory.md");
  });
});

describe("what can be attached", () => {
  it("refuses a file over the limit or one that is not text", () => {
    expect(attachmentProblem(ATTACHMENT_MAX_BYTES + 1, "a")).toBe("too-large");
    expect(attachmentProblem(3, "a\u0000b")).toBe("not-text");
    expect(attachmentProblem(ATTACHMENT_MAX_BYTES, "a,b")).toBeUndefined();
  });
});
