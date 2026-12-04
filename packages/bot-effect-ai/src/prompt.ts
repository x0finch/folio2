import type { BotTool, Section } from "@folio/bot";
import {
  FINISH_CONTRACT,
  MORE_TOOLS_HOW,
  MORE_TOOLS_TITLE,
  TOOL_SUMMARY_MAX_CHARS,
} from "./constants";

/** The first sentence of a description, for a tool that gives no summary of its own. */
const firstSentence = (description: string): string => {
  const line = description.split("\n")[0] ?? "";
  const end = line.search(/[.:](\s|$)/);
  const sentence = end === -1 ? line : line.slice(0, end);
  return sentence.length <= TOOL_SUMMARY_MAX_CHARS
    ? sentence
    : `${sentence.slice(0, TOOL_SUMMARY_MAX_CHARS)}…`;
};

/** The tools a run can load, each as a name and one line. */
export const moreToolsSection = (
  tools: ReadonlyArray<Pick<BotTool, "name" | "description" | "summary">>,
): Section => ({
  title: MORE_TOOLS_TITLE,
  body: [
    MORE_TOOLS_HOW,
    ...tools.map((tool) => `- ${tool.name}: ${tool.summary ?? firstSentence(tool.description)}`),
  ].join("\n"),
});

export const systemPrompt = (picture: ReadonlyArray<Section>): string =>
  [...picture.map((section) => `## ${section.title}\n${section.body}`), FINISH_CONTRACT].join(
    "\n\n",
  );
