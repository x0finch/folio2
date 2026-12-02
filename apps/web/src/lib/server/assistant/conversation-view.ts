import type { AssistantDoc, AssistantEvent, AssistantMessage } from "@folio/db";

// The conversation as the owner reads it: their letters and the assistant's messages in one
// timeline. Pure, so ordering and paging are tested without a database.

export type ConversationItem =
  | {
      readonly kind: "letter";
      readonly id: string;
      readonly at: number;
      readonly text: string;
      /** `pending` until a run took it; `dead` / `cancelled` when it was never answered. */
      readonly status: AssistantEvent["status"];
      readonly model: string | null;
    }
  | {
      readonly kind: "message";
      readonly id: string;
      readonly at: number;
      readonly text: string;
      readonly status: AssistantMessage["status"];
      /** Written by the system (a failure notice, a refusal), not by the assistant. */
      readonly system: boolean;
      readonly reply: boolean;
    };

/** Letters before replies at the same millisecond: a reply never precedes what it answers. */
const KIND_ORDER = { letter: 0, message: 1 } as const;

export const conversationItems = (
  letters: ReadonlyArray<AssistantEvent>,
  messages: ReadonlyArray<AssistantMessage>,
  page: { readonly before?: number | undefined; readonly limit: number },
): ConversationItem[] => {
  const all: ConversationItem[] = [
    ...letters.map(
      (event): ConversationItem => ({
        kind: "letter",
        id: event.id,
        at: event.createdAt,
        text: event.text ?? "",
        status: event.status,
        model: event.model ?? null,
      }),
    ),
    // A dropped message never reached the owner.
    ...messages
      .filter((message) => message.status !== "dropped")
      .map(
        (message): ConversationItem => ({
          kind: "message",
          id: message.id,
          at: message.sentAt ?? message.createdAt,
          text: message.text,
          status: message.status,
          system: message.system === true,
          reply: message.reply,
        }),
      ),
  ];
  const ordered = all.toSorted((a, b) => a.at - b.at || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
  const { before } = page;
  const window = before === undefined ? ordered : ordered.filter((item) => item.at < before);
  return window.slice(-page.limit);
};

export interface PendingApproval {
  readonly id: string;
  readonly tool: string;
  /** The arguments the assistant wants to call the tool with, as JSON. */
  readonly args: string;
  readonly requestedAt: number;
  /** The last moment the owner can approve an `ask` request. */
  readonly expiresAt: number | null;
  /** When an "unless you object" request runs by itself; null for one that waits for a yes. */
  readonly proceedsAt: number | null;
}

/**
 * A run ends before its reply is sent, so the page must say a message is about to arrive or the
 * client stops looking. One held for later (quiet hours) is not due and doesn't count.
 */
export const replyOnItsWay = (
  messages: ReadonlyArray<Pick<AssistantMessage, "status" | "dueAt">>,
  now: number,
): boolean =>
  messages.some(
    (message) =>
      message.status === "sending" || (message.status === "pending" && message.dueAt <= now),
  );

/** Requests still waiting on the owner; their bodies are the approval capability's own JSON. */
export const pendingApprovals = (docs: ReadonlyArray<AssistantDoc>): PendingApproval[] =>
  docs.flatMap((doc) => {
    try {
      const body = JSON.parse(doc.body) as {
        tool?: unknown;
        args?: unknown;
        status?: unknown;
        requestedAt?: unknown;
        expiresAt?: unknown;
        mode?: unknown;
        autoAt?: unknown;
      };
      if (body.status !== "pending" || typeof body.tool !== "string") return [];
      return [
        {
          id: doc.key,
          tool: body.tool,
          args: JSON.stringify(body.args ?? {}),
          requestedAt: typeof body.requestedAt === "number" ? body.requestedAt : doc.updatedAt,
          expiresAt: typeof body.expiresAt === "number" ? body.expiresAt : null,
          proceedsAt: body.mode === "auto" && typeof body.autoAt === "number" ? body.autoAt : null,
        },
      ];
    } catch {
      return [];
    }
  });
