import { createSerializationAdapter } from "@tanstack/react-router";
import { createStart } from "@tanstack/react-start";
import { InputError, type InputFailure } from "@/lib/core/input-error";

interface SerializedInputError {
  message: string;
  failure: { code: string; field?: string; params?: Record<string, string | number> };
}

// Runs ahead of the default plugin that reduces every Error to its message, so an input refusal
// reaches the form with its code and field.
const inputErrorAdapter = createSerializationAdapter({
  key: "folio-input-error",
  test: (value: unknown): value is InputError => value instanceof InputError,
  toSerializable: (error: InputError): SerializedInputError => ({
    message: error.message,
    failure: {
      code: error.code,
      ...(error.field === undefined ? {} : { field: error.field }),
      ...(error.params === undefined ? {} : { params: { ...error.params } }),
    },
  }),
  fromSerializable: ({ message, failure }: SerializedInputError) =>
    new InputError(message, failure satisfies InputFailure),
});

export const startInstance = createStart(() => ({ serializationAdapters: [inputErrorAdapter] }));
