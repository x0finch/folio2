export const FINISH_TOOL = "finish";

/** Cap on one model reply; the run's own token limit lowers it as the budget runs out. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

export const FALLBACK_SUMMARY_TEXT_CHARS = 200;

export const FINISH_DESCRIPTION =
  "End this run. Call it exactly once, as your last action, after every other tool call.";

export const FINISH_CONTRACT = [
  "## How a run ends",
  `Every run ends with one call to the \`${FINISH_TOOL}\` tool; nothing you write outside it is kept.`,
  "- `text`: what your owner reads, if this run's text is sent to them. Use an empty string to stay silent.",
  "- `summary`: a note to your later self, who will know this run only through it: what you looked at, what you made of it, what you told your owner. Never empty.",
].join("\n");

export const FINISH_DEMAND = `You stopped without calling \`${FINISH_TOOL}\`. Call it now with your final \`text\` and \`summary\`.`;
