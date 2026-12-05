import type { Capability } from "../capability";

export interface OnDemandConfig {
  /** Tools every run is handed whole: the ones most runs use. */
  readonly keep: ReadonlyArray<string>;
}

/**
 * Every run pays for the description of each tool it is handed, used or not. This leaves all but
 * the everyday ones as a name and a line the brain loads when it needs them. Listed last, so it
 * sees the tools every other capability added. A run whose handling names tools as `loaded` is
 * still handed those whole.
 */
export const onDemand = (config: OnDemandConfig): Capability => {
  const keep = new Set(config.keep);
  return {
    name: "on-demand",
    tools: (tools) =>
      tools.map((tool) =>
        keep.has(tool.name) || tool.native !== undefined ? tool : { ...tool, deferred: true },
      ),
  };
};
