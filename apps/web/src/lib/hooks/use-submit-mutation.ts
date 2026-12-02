import {
  type DefaultError,
  type MutateOptions,
  type UseMutationOptions,
  type UseMutationResult,
  useMutation,
} from "@tanstack/react-query";
import { useRef } from "react";

/**
 * `useMutation` for a submit: while one call is in flight, further calls join it instead of sending
 * again. `isPending` disables the button only after a render, and react-query notifies on a
 * timer, so a double click or a repeated Enter would otherwise reach the server twice.
 */
export function useSubmitMutation<
  TData = unknown,
  TError = DefaultError,
  TVariables = void,
  TContext = unknown,
>(
  options: UseMutationOptions<TData, TError, TVariables, TContext>,
): UseMutationResult<TData, TError, TVariables, TContext> {
  const mutation = useMutation(options);
  const inFlight = useRef<Promise<TData> | null>(null);

  const mutateAsync = (
    variables: TVariables,
    callOptions?: MutateOptions<TData, TError, TVariables, TContext>,
  ): Promise<TData> => {
    if (inFlight.current) return inFlight.current;
    const call = mutation.mutateAsync(variables, callOptions).finally(() => {
      inFlight.current = null;
    });
    inFlight.current = call;
    return call;
  };

  return {
    ...mutation,
    mutateAsync,
    // The error already lands in `mutation.error`; `mutate` never rejects.
    mutate: (variables, callOptions) => void mutateAsync(variables, callOptions).catch(() => {}),
  } as UseMutationResult<TData, TError, TVariables, TContext>;
}
