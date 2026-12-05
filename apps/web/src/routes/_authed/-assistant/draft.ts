// The message being written, kept per user for this browser tab: it survives a reload and a look
// at another view, and goes when the tab closes. Storage errors read as no draft and drop writes.

const keyOf = (userId: string) => `folio_assistant_draft:${userId}`;

export const readDraft = (userId: string): string => {
  try {
    return sessionStorage.getItem(keyOf(userId)) ?? "";
  } catch {
    return "";
  }
};

export const writeDraft = (userId: string, text: string): void => {
  try {
    if (text === "") sessionStorage.removeItem(keyOf(userId));
    else sessionStorage.setItem(keyOf(userId), text);
  } catch {}
};
