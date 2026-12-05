import type { Capability } from "../capability";
import type { BotEvent } from "../types";

export interface OnDemandConfig {
  /** Tools every run is handed whole: the ones most runs use. */
  readonly keep: ReadonlyArray<string>;
}

/** The tools an event says its run needs: a wake-up names them when it is set. */
const askedBy = (event: BotEvent): ReadonlyArray<string> => {
  const tools = (event.payload as { readonly tools?: unknown } | null | undefined)?.tools;
  return Array.isArray(tools) ? tools.filter((name) => typeof name === "string") : [];
};

/**
 * Every run pays for the description of each tool it is handed, used or not. This leaves all but
 * the everyday ones as a name and a line the brain loads when it needs them. Listed last, so it
 * sees the tools every other capability added. A run started by an event that names tools is
 * handed those whole too, so a recurring job does not spend a step loading them every time.
 */
export const onDemand = (config: OnDemandConfig): Capability => {
  const keep = new Set(config.keep);
  return {
    name: "on-demand",
    tools: (tools, ctx) => {
      const asked = new Set(ctx.trigger.events.flatMap(askedBy));
      return tools.map((tool) =>
        keep.has(tool.name) || asked.has(tool.name) || tool.native !== undefined
          ? tool
          : { ...tool, deferred: true },
      );
    },
  };
};
