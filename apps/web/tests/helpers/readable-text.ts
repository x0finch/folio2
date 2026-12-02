// What a person or a screen reader can read in a rendered tree: every text node except those
// <Sensitive> blurs (an `aria-hidden` chart tick is still on screen), plus the attributes that
// are announced or shown as tooltips outside `aria-hidden` subtrees. Used to prove that "hide
// balances" leaves no amount readable.

const READ_ATTRIBUTES = ["aria-label", "aria-valuetext", "title", "alt", "placeholder"] as const;

const isBlurred = (el: Element): boolean =>
  el instanceof HTMLElement && el.style.filter.includes("blur");

export function readableText(root: Element): string {
  const parts: string[] = [];
  const walk = (node: Node, announced: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (!(node instanceof Element) || isBlurred(node)) return;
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
