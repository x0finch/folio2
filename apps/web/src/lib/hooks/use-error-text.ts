import { useTranslations } from "use-intl";
import { inputFailureOf } from "@/lib/core/input-error";

type ErrorCode =
  | "required"
  | "tooLong"
  | "invalid"
  | "credentialsRejected"
  | "duplicateName"
  | "duplicateAccount"
  | "futureDate"
  | "tooEarly"
  | "neededByConfig"
  | "comma"
  | "notNumber"
  | "negative"
  | "notPositive"
  | "tooLarge"
  | "secret"
  | "pastDate";

const CODES: ReadonlySet<string> = new Set<ErrorCode>([
  "required",
  "tooLong",
  "invalid",
  "credentialsRejected",
  "duplicateName",
  "duplicateAccount",
  "futureDate",
  "tooEarly",
  "neededByConfig",
  "comma",
  "notNumber",
  "negative",
  "notPositive",
  "tooLarge",
  "secret",
  "pastDate",
]);

const isCode = (code: string): code is ErrorCode => CODES.has(code);

/**
 * The sentence to show for a failed server fn: an input failure in the user's language, naming the
 * field; anything else is `fallback` when given, else the server's message (written for the user),
 * never raw JSON.
 */
export function useErrorText(): (error: unknown, fallback?: string) => string {
  const t = useTranslations("Errors");
  const ti = useTranslations("Inputs");
  return (error, fallback) => {
    const input = inputFailureOf(error);
    if (input && isCode(input.code)) {
      const { field, params = {} } = input;
      const fieldLabel = params.fieldLabel;
      const fieldKey = `fields.${field ?? "other"}`;
      const named =
        typeof fieldLabel === "string"
          ? ti(fieldLabel as Parameters<typeof ti>[0])
          : t.has(fieldKey as Parameters<typeof t.has>[0])
            ? t(fieldKey as Parameters<typeof t>[0])
            : t("fields.other");
      return t(input.code, { ...params, field: named, name: String(params.name ?? "") });
    }
    if (fallback !== undefined) return fallback;
    if (error instanceof Error && error.message && !error.message.trimStart().startsWith("[")) {
      return error.message;
    }
    return t("generic");
  };
}
