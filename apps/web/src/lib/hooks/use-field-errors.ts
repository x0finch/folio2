import { type FormEvent, useState } from "react";
import { useTranslations } from "use-intl";

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

const isField = (el: Element): el is Field =>
  el instanceof HTMLInputElement ||
  el instanceof HTMLTextAreaElement ||
  el instanceof HTMLSelectElement;

/**
 * A form's own field checks (`required`, `minLength`, `type="email"`) said under each field in the
 * UI language, instead of the browser's bubble in the browser's language. Spread `form(onValid)` on
 * the `<form>` and pass `errorOf(id)` to each field's `error`; typing in a field clears its error.
 */
export function useFieldErrors() {
  const t = useTranslations("Common");
  const [errors, setErrors] = useState<Record<string, string>>({});

  const problemOf = (el: Field): string | null => {
    const v = el.validity;
    if (v.valueMissing) return t("fieldRequired");
    // `tooShort` only counts a value the user typed; a pasted or autofilled one is just as short.
    const min = "minLength" in el ? el.minLength : -1;
    if (v.tooShort || (min > 0 && el.value.length > 0 && el.value.length < min)) {
      return t("fieldTooShort", { min });
    }
    if (v.typeMismatch && el.type === "email") return t("fieldInvalidEmail");
    return v.valid ? null : t("fieldInvalid");
  };

  const form = (onValid: (event: FormEvent<HTMLFormElement>) => void) => ({
    noValidate: true,
    onSubmit: (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const found: Record<string, string> = {};
      for (const el of event.currentTarget.elements) {
        if (!isField(el) || !el.id || el.disabled) continue;
        const problem = problemOf(el);
        if (problem) found[el.id] = problem;
      }
      setErrors(found);
      if (Object.keys(found).length > 0) return;
      onValid(event);
    },
    onInput: (event: FormEvent<HTMLFormElement>) => {
      const id = (event.target as Element).id;
      if (!id || !(id in errors)) return;
      setErrors(({ [id]: _cleared, ...rest }) => rest);
    },
  });

  return { form, errorOf: (id: string): string | undefined => errors[id] };
}
