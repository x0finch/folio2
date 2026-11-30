import { Option } from "effect";

export const PROVIDERS = ["anthropic", "openai", "openrouter"] as const;

export type Provider = (typeof PROVIDERS)[number];

/** One model of one provider; `model` is the provider's own id, passed through untouched. */
export interface ModelRef {
  readonly provider: Provider;
  readonly model: string;
}

const SEPARATOR = ":";

export const isProvider = (value: string): value is Provider =>
  (PROVIDERS as ReadonlyArray<string>).includes(value);

/** The string a reference travels as through the kernel, which only carries it. */
export const encodeModelRef = (ref: ModelRef): string => `${ref.provider}${SEPARATOR}${ref.model}`;

/** Split on the first colon only: model ids carry slashes and colons of their own. */
export const parseModelRef = (text: string): Option.Option<ModelRef> => {
  const at = text.indexOf(SEPARATOR);
  if (at < 0) return Option.none();
  const provider = text.slice(0, at);
  const model = text.slice(at + 1);
  if (!isProvider(provider) || model === "" || model !== model.trim()) return Option.none();
  return Option.some({ provider, model });
};
