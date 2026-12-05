import { useSyncExternalStore } from "react";
import type { LiveEvent } from "@/lib/core/assistant-live";

// What the thread knows before the server does: the owner's letters on their way (or that never
// got there), and the run the event stream says is going on. The server's thread stays in
// react-query; this holds only what it cannot list yet.

/** Why a letter never reached the server, as the page says it. */
export type SendFailure = "offline" | "full" | "refused";

export interface OutgoingLetter {
  readonly id: string;
  readonly at: number;
  readonly text: string;
  readonly model: string | undefined;
  readonly private: boolean;
  /** The files attached to it, as paths among the assistant's files. */
  readonly files?: ReadonlyArray<string>;
  readonly status: "sending" | "sent" | "failed";
  /** The server's id once it took the letter: the thread shows its copy from then on. */
  readonly serverId: string | null;
  readonly failure: SendFailure | null;
}

/** A run the stream announced and has not yet ended. */
export interface LiveRun {
  /** The event kind that woke it. */
  readonly kind: string;
  /** The tools it has called so far, in order. */
  readonly tools: ReadonlyArray<string>;
  /** Its answer as far as it has been written; empty until it starts one. */
  readonly text: string;
}

export interface ThreadState {
  readonly outgoing: ReadonlyArray<OutgoingLetter>;
  readonly run: LiveRun | null;
  /** The answer the last run wrote here, kept until the thread lists it or another run starts. */
  readonly said: string;
}

export type ThreadAction =
  | {
      readonly type: "send";
      readonly letter: Pick<OutgoingLetter, "id" | "at" | "text" | "model" | "private" | "files">;
    }
  | { readonly type: "sent"; readonly id: string; readonly serverId: string }
  | { readonly type: "fail"; readonly id: string; readonly failure: SendFailure }
  | { readonly type: "retry"; readonly id: string }
  | { readonly type: "discard"; readonly id: string }
  | { readonly type: "live"; readonly event: LiveEvent };

export const EMPTY_THREAD: ThreadState = { outgoing: [], run: null, said: "" };

const patch = (state: ThreadState, id: string, over: Partial<OutgoingLetter>): ThreadState => ({
  ...state,
  outgoing: state.outgoing.map((letter) => (letter.id === id ? { ...letter, ...over } : letter)),
});

export const reduceThread = (state: ThreadState, action: ThreadAction): ThreadState => {
  switch (action.type) {
    case "send":
      return {
        ...state,
        outgoing: [
          // A letter outside private mode makes the server erase the private exchange: one it took
          // will never be listed again, and must not come back here as waiting.
          ...(action.letter.private
            ? state.outgoing
            : state.outgoing.filter((letter) => !(letter.private && letter.serverId !== null))),
          { ...action.letter, status: "sending", serverId: null, failure: null },
        ],
      };
    case "sent":
      return patch(state, action.id, { status: "sent", serverId: action.serverId });
    case "fail":
      return patch(state, action.id, { status: "failed", failure: action.failure });
    case "retry":
      return patch(state, action.id, { status: "sending", failure: null });
    case "discard":
      return { ...state, outgoing: state.outgoing.filter((letter) => letter.id !== action.id) };
    case "live":
      switch (action.event.type) {
        case "run-started":
          return { ...state, run: { kind: action.event.kind, tools: [], text: "" }, said: "" };
        case "tool":
          return {
            ...state,
            run: {
              kind: state.run?.kind ?? "",
              tools: [...(state.run?.tools ?? []), action.event.name],
              text: state.run?.text ?? "",
            },
          };
        // Text for a run this page never saw start is dropped: its beginning was missed.
        case "text":
          return state.run === null
            ? state
            : { ...state, run: { ...state.run, text: state.run.text + action.event.delta } };
        case "text-reset":
          return state.run === null ? state : { ...state, run: { ...state.run, text: "" } };
        case "run-ended":
          return { ...state, run: null, said: state.run?.text ?? "" };
        case "message":
          return state;
      }
  }
};

/**
 * The letters still to show as the page's own: a sent one goes once the server's thread lists it,
 * so nothing blinks out between the send and the refetch.
 */
export const pendingLetters = (
  state: ThreadState,
  listed: ReadonlySet<string>,
): ReadonlyArray<OutgoingLetter> =>
  state.outgoing.filter((letter) => letter.serverId === null || !listed.has(letter.serverId));

/** What a failed send tells about why: no network, the assistant's inbox full, or anything else. */
export const sendFailureOf = (error: unknown, online: boolean): SendFailure => {
  if (!online || error instanceof TypeError) return "offline";
  const message = error instanceof Error ? error.message : String(error);
  return /inbox|too many/i.test(message) ? "full" : "refused";
};

export interface ThreadStore {
  readonly get: () => ThreadState;
  readonly dispatch: (action: ThreadAction) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

export const createThreadStore = (): ThreadStore => {
  let state = EMPTY_THREAD;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    dispatch: (action) => {
      const next = reduceThread(state, action);
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export const useThreadState = (store: ThreadStore): ThreadState =>
  useSyncExternalStore(store.subscribe, store.get, store.get);
