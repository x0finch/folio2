import { describe, expect, it } from "vitest";
import { sourcesOf } from "@/lib/core/assistant-sources";

describe("the pages an answer links to", () => {
  it("lists each once in first-linked order, by what the answer called it and its site", () => {
    const answer = [
      "ETF inflows continued ([Reuters](https://www.reuters.com/markets/etf)).",
      "- The upgrade has a date: [**core devs**](https://blog.ethereum.org/2026/12/01/date)",
      "- Again [the same story](https://www.reuters.com/markets/etf)",
      "- Bare: [https://example.org/x](https://example.org/x)",
    ].join("\n");
    expect(sourcesOf(answer)).toEqual([
      {
        id: "s1",
        url: "https://www.reuters.com/markets/etf",
        title: "Reuters",
        site: "reuters.com",
      },
      {
        id: "s2",
        url: "https://blog.ethereum.org/2026/12/01/date",
        title: "core devs",
        site: "blog.ethereum.org",
      },
      { id: "s3", url: "https://example.org/x", title: "example.org", site: "example.org" },
    ]);
  });

  it("reads no link out of code, and none that is not a web address", () => {
    const answer =
      "See [the file](files/report.md) and [mail](mailto:a@b.c).\n\n```md\n[x](https://in-code.example)\n```";
    expect(sourcesOf(answer)).toEqual([]);
  });
});
