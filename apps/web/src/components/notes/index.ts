// React renderers for provider display notes: <NoteView> renders one Note, <NoteIndicator> is the
// balance-level icon with a hover popover. Number formatting is injected via formatNumber, so the
// caller decides locale and precision; amounts render through <Sensitive>.
export { NoteIndicator } from "./note-indicator";
export { NoteIconGlyph, NoteView } from "./note-view";
