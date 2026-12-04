export const FINISH_TOOL = "finish";

/** Cap on one model reply; the run's own token limit lowers it as the budget runs out. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

export const FALLBACK_SUMMARY_TEXT_CHARS = 200;

export const FINISH_DESCRIPTION =
  "End this run. Call it exactly once, as your last action, after every other tool call.";

export const FINISH_CONTRACT = [
  "## How a run ends",
  `Every run ends with one call to the \`${FINISH_TOOL}\` tool; nothing you write outside it is kept.`,
  "- `text`: what the user reads; the run's instruction says where it goes. Use an empty string to stay silent.",
  "- `summary`: a note to your later self, who will know this run only through it: what you did and decided, what you set up for later, and what you told the user. Leave figures out: they go stale and your tools give fresh ones. Never empty.",
  "- `topic`: two to five words naming what this exchange is about, in the user's language, as a heading in the thread. While the subject is the one your last run named, repeat that topic exactly; leave it out when you stay silent.",
].join("\n");

export const LOAD_TOOLS = "load_tools";
export const LOAD_TOOLS_DESCRIPTION =
  'Load tools from "More tools you can load" by name. Their full descriptions arrive with your next step, and you call them like any other tool for the rest of this run.';
export const MORE_TOOLS_TITLE = "More tools you can load";
export const MORE_TOOLS_HOW = `These tools exist but are not loaded. To use one, first call \`${LOAD_TOOLS}\` with its name (several at once when you need several); never tell the user you cannot do something a tool here does.`;
/** A catalogue line is a hint, not the description. */
export const TOOL_SUMMARY_MAX_CHARS = 140;

export const FINISH_DEMAND = `You stopped without calling \`${FINISH_TOOL}\`. Call it now with your final \`text\` and \`summary\`.`;

/** Each provider's own origin, in the form its Effect AI client takes as `apiUrl`. */
export const DEFAULT_BASE_URLS = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
} as const;

export const ANTHROPIC_API_VERSION = "2023-06-01";

/** The Responses API rejects a smaller `max_output_tokens`. */
export const OPENAI_MIN_OUTPUT_TOKENS = 16;

export const MODEL_LIST_TIMEOUT_MS = 20_000;

/** Anthropic's largest page; its whole catalogue fits in one. */
export const ANTHROPIC_MODELS_PAGE_SIZE = 1000;
export const ANTHROPIC_MODELS_MAX_PAGES = 5;

export const TOKENS_PER_MILLION = 1_000_000;
