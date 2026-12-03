import { act, fireEvent } from "@testing-library/react";

const WIDTH = 300;

// Drags a mouse across a chart's inspector (jsdom has no layout, so the slider is given a width),
// one pointermove per fraction of the plot.
export function scrubAcross(slider: HTMLElement, fractions: readonly number[]) {
  slider.getBoundingClientRect = () => new DOMRect(0, 0, WIDTH, 128);
  const at = (f: number) => ({ clientX: f * WIDTH, buttons: 1, pointerType: "mouse" });
  act(() => {
    fireEvent.pointerDown(slider, at(fractions[0] ?? 0));
  });
  for (const f of fractions) {
    act(() => {
      fireEvent.pointerMove(slider, at(f));
    });
  }
}
