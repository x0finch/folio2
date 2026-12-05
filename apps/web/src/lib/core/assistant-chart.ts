// A chart the assistant put in an answer: a fenced block tagged `chart` holding this JSON. Pure, so
// the page draws it and a channel that cannot draw says the same numbers as lines of text.

interface ChartPoint {
  readonly label: string;
  readonly value: number;
}

export interface ChartSpec {
  /** `line` for a number over time, `donut` for the parts of a whole. */
  readonly type: "line" | "donut";
  readonly title?: string;
  /** What the values are in, e.g. `USD` or `%`. */
  readonly unit?: string;
  readonly points: ReadonlyArray<ChartPoint>;
}

const MIN_POINTS = 2;
const MAX_LINE_POINTS = 366;
const MAX_DONUT_POINTS = 12;
const MAX_LABEL_CHARS = 40;
const MAX_TITLE_CHARS = 80;
const MAX_UNIT_CHARS = 8;

const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() !== "" && value.length <= max
    ? value.trim()
    : undefined;

const pointOf = (raw: unknown): ChartPoint | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const { label, value } = raw as Record<string, unknown>;
  const named = text(label, MAX_LABEL_CHARS);
  return named !== undefined && typeof value === "number" && Number.isFinite(value)
    ? { label: named, value }
    : null;
};

/** The chart a block describes, or null when it is not one this page can draw. */
export const parseChart = (json: string): ChartSpec | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const { type, title, unit, points } = raw as Record<string, unknown>;
  if ((type !== "line" && type !== "donut") || !Array.isArray(points)) return null;
  const parsed = points.map(pointOf);
  const max = type === "line" ? MAX_LINE_POINTS : MAX_DONUT_POINTS;
  if (parsed.length < MIN_POINTS || parsed.length > max || parsed.includes(null)) return null;
  const kept = parsed as ReadonlyArray<ChartPoint>;
  // A share of a whole cannot be negative, and a whole of nothing has no shares.
  if (type === "donut" && (kept.some((p) => p.value < 0) || kept.every((p) => p.value === 0)))
    return null;
  const named = text(title, MAX_TITLE_CHARS);
  const measured = text(unit, MAX_UNIT_CHARS);
  return {
    type,
    ...(named === undefined ? {} : { title: named }),
    ...(measured === undefined ? {} : { unit: measured }),
    points: kept,
  };
};

const WHOLE_BLOCK = /^```chart[^\n]*\n([\s\S]*?)\n```\s*$/;

/** The chart, when the text is one chart block and nothing else. */
export const chartOf = (text: string): ChartSpec | null => {
  const body = WHOLE_BLOCK.exec(text.trim())?.[1];
  return body === undefined ? null : parseChart(body);
};

const CHART_BLOCK = /^```chart[^\n]*\n([\s\S]*?)\n```[ \t]*$/gm;

const asLines = (chart: ChartSpec): string =>
  [
    ...(chart.title === undefined ? [] : [`**${chart.title}**`]),
    ...chart.points.map(
      (point) =>
        `- ${point.label}: ${point.value}${chart.unit === undefined ? "" : ` ${chart.unit}`}`,
    ),
  ].join("\n");

/** The text with each chart said as a list of its numbers, for where nothing can draw one. */
export const chartsAsText = (answer: string): string =>
  answer.replace(CHART_BLOCK, (block, json: string) => {
    const chart = parseChart(json);
    return chart === null ? block : asLines(chart);
  });

const OPENING = /^```chart[^\n]*$/gm;
const CLOSING = /^```[ \t]*$/m;

/**
 * An answer still being written, without a chart block that has not closed yet: half a chart is
 * unreadable JSON, so the page holds a place for it until it is whole.
 */
export const withoutOpenChart = (
  writing: string,
): { readonly text: string; readonly drawing: boolean } => {
  const last = [...writing.matchAll(OPENING)].at(-1);
  if (last === undefined) return { text: writing, drawing: false };
  const body = writing.slice(last.index + last[0].length);
  return CLOSING.test(body)
    ? { text: writing, drawing: false }
    : { text: writing.slice(0, last.index).trimEnd(), drawing: true };
};
