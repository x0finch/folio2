import { describe, expect, it } from "vitest";
import { chartsAsText, parseChart, withoutOpenChart } from "@/lib/core/assistant-chart";

const line = JSON.stringify({
  type: "line",
  title: "Net worth",
  unit: "USD",
  points: [
    { label: "Dec 1", value: 1200 },
    { label: "Dec 2", value: 1350.5 },
  ],
});

describe("a chart in an answer", () => {
  it("reads a line and a donut with their title, unit and points", () => {
    expect(parseChart(line)).toEqual({
      type: "line",
      title: "Net worth",
      unit: "USD",
      points: [
        { label: "Dec 1", value: 1200 },
        { label: "Dec 2", value: 1350.5 },
      ],
    });
    expect(
      parseChart(
        '{"type":"donut","points":[{"label":"BTC","value":58},{"label":"ETH","value":42}]}',
      ),
    ).toEqual({
      type: "donut",
      points: [
        { label: "BTC", value: 58 },
        { label: "ETH", value: 42 },
      ],
    });
  });

  it("refuses what it cannot draw: bad JSON, an unknown type, one point, a value that is no number, a negative or empty whole, too many parts", () => {
    const points = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ label: `p${i}`, value: i + 1 }));
    expect(parseChart("{not json")).toBeNull();
    expect(parseChart(JSON.stringify({ type: "radar", points: points(3) }))).toBeNull();
    expect(parseChart(JSON.stringify({ type: "line", points: points(1) }))).toBeNull();
    expect(
      parseChart('{"type":"line","points":[{"label":"a","value":"1"},{"label":"b","value":2}]}'),
    ).toBeNull();
    expect(
      parseChart('{"type":"donut","points":[{"label":"a","value":-1},{"label":"b","value":2}]}'),
    ).toBeNull();
    expect(
      parseChart('{"type":"donut","points":[{"label":"a","value":0},{"label":"b","value":0}]}'),
    ).toBeNull();
    expect(parseChart(JSON.stringify({ type: "donut", points: points(13) }))).toBeNull();
    expect(parseChart(JSON.stringify({ type: "line", points: points(13) }))).not.toBeNull();
  });

  it("says a chart as a list of its numbers where none can be drawn, and leaves other blocks alone", () => {
    const answer = `Up this week.\n\n\`\`\`chart\n${line}\n\`\`\`\n\n\`\`\`js\nconst a = 1;\n\`\`\`\n\n\`\`\`chart\n{broken\n\`\`\``;
    expect(chartsAsText(answer)).toBe(
      "Up this week.\n\n**Net worth**\n- Dec 1: 1200 USD\n- Dec 2: 1350.5 USD\n\n```js\nconst a = 1;\n```\n\n```chart\n{broken\n```",
    );
  });

  it("holds back a chart block that has not closed yet, and nothing else", () => {
    expect(withoutOpenChart('Up.\n\n```chart\n{"type":"li')).toEqual({
      text: "Up.",
      drawing: true,
    });
    const whole = `Up.\n\n\`\`\`chart\n${line}\n\`\`\`\n\nDone.`;
    expect(withoutOpenChart(whole)).toEqual({ text: whole, drawing: false });
    expect(withoutOpenChart("```js\nconst a")).toEqual({ text: "```js\nconst a", drawing: false });
    expect(withoutOpenChart(`${whole}\n\n\`\`\`chart\n{`)).toEqual({ text: whole, drawing: true });
  });
});
