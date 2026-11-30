import type { Section } from "@folio/bot";
import { FINISH_CONTRACT } from "./constants";

export const systemPrompt = (picture: ReadonlyArray<Section>): string =>
  [...picture.map((section) => `## ${section.title}\n${section.body}`), FINISH_CONTRACT].join(
    "\n\n",
  );
