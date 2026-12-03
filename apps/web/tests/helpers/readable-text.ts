import { fireEvent } from "@testing-library/react";

// What a person, a screen reader, copy or find-in-page can read in a rendered tree: every text
// node, blurred or `aria-hidden` ones included (a blur is only paint, the text is still selectable),
// plus the attributes that are announced or shown as tooltips outside `aria-hidden` subtrees. Used
// to prove that "hide balances" leaves no amount readable.

const READ_ATTRIBUTES = ["aria-label", "aria-valuetext", "title", "alt", "placeholder"] as const;

export function readableText(root: Element): string {
  const parts: string[] = [];
  const walk = (node: Node, announced: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (!(node instanceof Element)) return;
    const stillAnnounced = announced && node.getAttribute("aria-hidden") !== "true";
    if (stillAnnounced) {
      for (const name of READ_ATTRIBUTES) {
        const value = node.getAttribute(name);
        if (value) parts.push(` ${value} `);
      }
    }
    for (const child of node.childNodes) walk(child, stillAnnounced);
  };
  walk(root, true);
  return parts.join("");
}

// Percentages are shares, not amounts.
const PERCENT = /[−+-]?\d+(?:\.\d+)?%/g;

/** Every digit-bearing fragment left after removing percentages and the `allowed` literals. */
export function readableNumbers(root: Element, allowed: readonly string[] = []): string[] {
  let text = readableText(root);
  for (const literal of allowed) text = text.split(literal).join(" ");
  return text.replace(PERCENT, " ").match(/[^\s]*\d[^\s]*/g) ?? [];
}

/** What each balance mask under `root` stands in for: each is tapped, read and tapped closed again. */
export function revealMasked(root: Element): string[] {
  const masks = [...root.querySelectorAll('[role="button"][aria-pressed="false"]')];
  return masks.map((mask) => {
    fireEvent.click(mask);
    const shown = mask.textContent ?? "";
    fireEvent.click(mask);
    return shown;
  });
}
