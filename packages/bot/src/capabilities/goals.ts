import { Effect, Option, Schema } from "effect";
import type { Inbound } from "../bot";
import type { Capability, Handling } from "../capability";
import { ToolError } from "../ports";

export const GOALS_NAMESPACE = "goals";
export const GOALS_KEY = "current";
export const GOALS_SET = "goals-set";
export const PROPOSE_GOALS = "propose_goals";

/** Says whose they are, not how they came about: a change nobody objected to was never confirmed. */
export const GOALS_SECTION_TITLE = "What your owner wants from you";

export const DEFAULT_GOALS_MAX_CHARS = 4_000;

export interface GoalsConfig {
  /** Goals are in every picture, so their size is a cost every run pays. */
  readonly maxChars: number;
}

export const DEFAULT_GOALS_CONFIG: GoalsConfig = { maxChars: DEFAULT_GOALS_MAX_CHARS };

const NO_GOALS =
  "No goals are set yet, so you do not know what your owner wants you to watch or when to speak. Answer whatever they ask first; then, where it fits, ask what they want from you, once rather than in every reply. Until they say, speak unprompted only when they asked you to.";

const decodeProposal = Schema.decodeUnknownOption(Schema.Struct({ text: Schema.String }));

/**
 * The owner sets the goals directly. `id` is the delivery's id: pass your own to make a retried
 * delivery a duplicate.
 */
export const setGoals = (text: string, id: string = crypto.randomUUID()): Inbound => ({
  id: `${GOALS_SET}:${id}`,
  kind: GOALS_SET,
  provenance: "owner",
  text,
});

/**
 * Its goals are not its own: it reads them in every picture and can only propose a change.
 * `propose_goals` needs approval, so list the approval capability after this one: a proposal the
 * owner asked for takes effect unless they revoke it, any other needs their yes. Without it the
 * brain has no way to change its goals at all.
 */
export const goals = (config: Partial<GoalsConfig> = {}): Capability => {
  const { maxChars } = { ...DEFAULT_GOALS_CONFIG, ...config };
  const tooLong = `goals must fit in ${maxChars} characters`;

  return {
    name: "goals",
    recall: (ctx) =>
      Effect.map(ctx.doc(GOALS_NAMESPACE, GOALS_KEY), (doc) => {
        const text = doc?.body.trim() ?? "";
        return [{ title: GOALS_SECTION_TITLE, body: text === "" ? NO_GOALS : text }];
      }),
    // A private conversation leaves nothing behind, goals included.
    tools: (tools, ctx) =>
      ctx.trigger.private
        ? tools
        : [
            ...tools,
            {
              name: PROPOSE_GOALS,
              description: `Set your goals: your owner's standing brief to you, shown in every run under "What your owner wants from you": what to watch for them, when to speak up, what to leave alone. Use it when your owner tells you what they want from you in general, in any words. Goals are for lasting wishes about your work; a watch for a few weeks or anything at a time is a wake-up, and a fact about your owner is a memory. The text replaces the goals in full, so send the current goals with your change worked in. Write them in your owner's voice and language, addressed to you ("Tell me when BTC and ETH together fall below 70% of my portfolio."). If your owner asked for this in the message you are answering, it takes effect after a short notice unless they object; otherwise it waits for their yes. Either way, tell them what you proposed.`,
              parameters: {
                type: "object",
                properties: {
                  text: {
                    type: "string",
                    description: "The full new goals, existing ones included.",
                    maxLength: maxChars,
                  },
                },
                required: ["text"],
                additionalProperties: false,
              },
              needsApproval: "unless-revoked",
              requestText: (args: unknown) =>
                Option.match(decodeProposal(args), {
                  onNone: () => "change your goals",
                  onSome: ({ text }) => `set your goals to:\n${text.trim()}`,
                }),
              execute: (args) =>
                Effect.gen(function* () {
                  const proposal = decodeProposal(args);
                  if (Option.isNone(proposal))
                    return yield* new ToolError({ reason: "expected { text: string }" });
                  const text = proposal.value.text.trim();
                  if (text === "") return yield* new ToolError({ reason: "goals cannot be empty" });
                  if (text.length > maxChars) return yield* new ToolError({ reason: tooLong });
                  // Guarded, this only runs on the owner's yes or on their own unrevoked ask: the goals are theirs.
                  yield* ctx.draft.putDoc(GOALS_NAMESPACE, GOALS_KEY, text, "owner");
                  return { status: "goals updated" };
                }),
            },
          ],
    handle: {
      [GOALS_SET]: (events, ctx) =>
        Effect.gen(function* () {
          const skip = (summary: string): Handling => ({ _tag: "Skip", summary });
          const latest = events.findLast((event) => event.provenance === "owner");
          if (latest === undefined)
            return skip(`${GOALS_SET}: ignored, it did not come from the owner`);
          const text = (latest.text ?? "").trim();
          if (text.length > maxChars) {
            ctx.draft.send({ text: `I did not save your goals: ${tooLong}.` });
            return skip(`${GOALS_SET}: refused, too long`);
          }
          if (text === "") {
            ctx.draft.deleteDoc(GOALS_NAMESPACE, GOALS_KEY);
            return skip(`${GOALS_SET}: the owner cleared the goals`);
          }
          yield* ctx.draft.putDoc(GOALS_NAMESPACE, GOALS_KEY, text, "owner");
          return skip(`${GOALS_SET}: the owner set the goals`);
        }),
    },
  };
};
