import { describe, expect, it } from "vitest";
import { emailSubject, markdownToHtml, splitText } from "@/lib/server/assistant/channel-text";

// The bot's words shaped for a channel: email's HTML never carries a tag the bot wrote, and long
// text reaches Telegram in pieces it accepts.

describe("the assistant's words in a channel", () => {
  it("renders the bot's markdown as escaped HTML", () => {
    expect(
      markdownToHtml(
        "## Weekly summary\n\nYou hold **12,000 USD**, up *3%*.\nSee [the page](https://example.com/a?b=1&c=2).\n\n- BTC `0.5`\n- ETH <b>2</b>\n\n<script>alert(1)</script> [x](javascript:alert(1))",
      ),
    ).toBe(
      [
        "<p><strong>Weekly summary</strong></p>",
        '<p>You hold <strong>12,000 USD</strong>, up <em>3%</em>.<br>See <a href="https://example.com/a?b=1&amp;c=2">the page</a>.</p>',
        "<ul><li>BTC <code>0.5</code></li><li>ETH &lt;b&gt;2&lt;/b&gt;</li></ul>",
        "<p>&lt;script&gt;alert(1)&lt;/script&gt; [x](javascript:alert(1))</p>",
      ].join("\n"),
    );
  });

  it("names the sender and the start of the message in the subject", () => {
    expect(emailSubject("## Weekly summary\n\nBody", "Ada")).toBe("Ada: Weekly summary");
    expect(emailSubject("x".repeat(100), "Ada")).toBe(`Ada: ${"x".repeat(72)}…`);
  });

  it("cuts long text for Telegram at a line break, never losing a character", () => {
    const first = "a".repeat(30);
    const second = "b".repeat(30);
    expect(splitText(`${first}\n${second}`, 40)).toEqual([first, second]);
    expect(splitText("c".repeat(50), 40)).toEqual(["c".repeat(40), "c".repeat(10)]);
  });
});
