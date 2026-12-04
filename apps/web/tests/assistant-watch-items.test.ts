import { describe, expect, it } from "vitest";
import { itemsOf } from "@/lib/server/assistant/watch-items";

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>News</title>
<item><title>ETH staking yield falls</title><link>https://n.example/1</link><guid>g-1</guid><description>Yield is down.</description></item>
<item><title>BTC ETF inflows</title><link>https://n.example/2</link></item>
</channel></rss>`;

const ATOM = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Blog</title>
<entry><id>tag:blog,2026:1</id><title>First post</title><link href="https://b.example/1"/></entry></feed>`;

describe("what a watched source shows", () => {
  it("reads a feed's entries, named by guid, then by link", () => {
    const items = itemsOf("application/rss+xml", RSS);
    expect(items?.map((item) => item.id)).toEqual(["g-1", "https://n.example/2"]);
    expect(items?.[0]?.text).toContain("ETH staking yield falls");
    expect(items?.[0]?.text).toContain("Yield is down.");
    expect(itemsOf("application/atom+xml", ATOM)).toMatchObject([{ id: "tag:blog,2026:1" }]);
  });

  it("reads a JSON list, at the top or as the document's only list, named by its id field", () => {
    const list = [
      { id: 7, title: "Seven" },
      { id: 8, title: "Eight" },
    ];
    expect(itemsOf("application/json", JSON.stringify(list))?.map((item) => item.id)).toEqual([
      "7",
      "8",
    ]);
    const wrapped = JSON.stringify({ status: "ok", articles: list });
    expect(itemsOf("application/json", wrapped)?.[1]?.text).toContain("Eight");
  });

  it("names a record without an id by its content, so an edit reads as new", () => {
    const one = itemsOf("application/json", JSON.stringify([{ price: 1 }]));
    const other = itemsOf("application/json", JSON.stringify([{ price: 2 }]));
    expect(one?.[0]?.id).not.toBe(other?.[0]?.id);
  });

  it("takes a page or a lone JSON value as one item that changes with its content", () => {
    const before = itemsOf("text/html", "<p>Price: 10</p>");
    const same = itemsOf("text/html", "<p>Price:   10</p>");
    const after = itemsOf("text/html", "<p>Price: 11</p>");
    expect(before).toHaveLength(1);
    expect(before?.[0]?.text).toBe("Price: 10");
    expect(same?.[0]?.id).toBe(before?.[0]?.id);
    expect(after?.[0]?.id).not.toBe(before?.[0]?.id);
    expect(itemsOf("application/json", '{"price":10}')).toHaveLength(1);
  });

  it("has nothing to show for a body that is not text", () => {
    expect(itemsOf("image/png", "\u0000")).toBeUndefined();
  });
});
