// Bringing the assistant's settings into view from another page. The settings page may not have
// loaded yet when the navigation settles, so a reveal it missed is kept for the section to take up
// when it mounts. Not in the URL: it carries only `?portfolio` and `?focus`.

export const ASSISTANT_SECTION_ID = "assistant-settings";

let pendingReveal = false;

export function revealAssistantSettings(): void {
  requestAnimationFrame(() => {
    const section = document.getElementById(ASSISTANT_SECTION_ID);
    if (section) section.scrollIntoView({ block: "start" });
    else pendingReveal = true;
  });
}

/** Ref callback for the section. */
export function takePendingReveal(section: HTMLElement | null): void {
  if (!section || !pendingReveal) return;
  pendingReveal = false;
  section.scrollIntoView({ block: "start" });
}
