import { describe, expect, it } from "vite-plus/test";

import { createDoubleShiftDetector, DOUBLE_SHIFT_INTERVAL_MS } from "./doubleShift";

type Step =
  | {
      readonly down: string;
      readonly at: number;
      readonly repeat?: boolean;
      readonly meta?: boolean;
    }
  | { readonly up: string; readonly at: number };

function fires(steps: ReadonlyArray<Step>, detector = createDoubleShiftDetector()): number {
  let count = 0;
  for (const step of steps) {
    const base = { isComposing: false, altKey: false, ctrlKey: false };
    if ("down" in step) {
      detector.keyDown({
        ...base,
        key: step.down,
        repeat: step.repeat ?? false,
        metaKey: step.meta ?? false,
        timeStamp: step.at,
      });
    } else if (
      detector.keyUp({ ...base, key: step.up, repeat: false, metaKey: false, timeStamp: step.at })
    ) {
      count += 1;
    }
  }
  return count;
}

const tap = (at: number): Step[] => [
  { down: "Shift", at },
  { up: "Shift", at: at + 60 },
];

describe("createDoubleShiftDetector", () => {
  it("fires on two quick taps of Shift alone", () => {
    expect(fires([...tap(0), ...tap(200)])).toBe(1);
  });

  it("does not fire when the taps are too far apart", () => {
    expect(fires([...tap(0), ...tap(60 + DOUBLE_SHIFT_INTERVAL_MS + 1)])).toBe(0);
  });

  it("counts a late tap as the first of a new pair", () => {
    expect(fires([...tap(0), ...tap(1_000), ...tap(1_200)])).toBe(1);
  });

  it("does not fire while typing capitals", () => {
    expect(
      fires([
        { down: "Shift", at: 0 },
        { down: "H", at: 30 },
        { up: "H", at: 60 },
        { up: "Shift", at: 80 },
        { down: "Shift", at: 150 },
        { down: "W", at: 180 },
        { up: "W", at: 200 },
        { up: "Shift", at: 220 },
      ]),
    ).toBe(0);
  });

  it("does not fire when a lone tap is followed by a capital letter", () => {
    expect(
      fires([
        ...tap(0),
        { down: "Shift", at: 150 },
        { down: "A", at: 180 },
        { up: "Shift", at: 220 },
      ]),
    ).toBe(0);
  });

  it("does not fire when Shift is held and released", () => {
    expect(fires([...tap(0), { down: "Shift", at: 100 }, { up: "Shift", at: 900 }])).toBe(0);
    expect(
      fires([
        ...tap(0),
        { down: "Shift", at: 100 },
        { down: "Shift", at: 400, repeat: true },
        { up: "Shift", at: 900 },
      ]),
    ).toBe(0);
  });

  it("does not fire for Shift chords with another modifier", () => {
    expect(
      fires([...tap(0), { down: "Shift", at: 150, meta: true }, { up: "Shift", at: 200 }]),
    ).toBe(0);
  });

  it("does not fire across a reset, such as a click between the taps", () => {
    const detector = createDoubleShiftDetector();
    fires(tap(0), detector);
    detector.reset();
    expect(fires(tap(200), detector)).toBe(0);
  });

  it("fires again for a second pair, not for the third tap", () => {
    expect(fires([...tap(0), ...tap(150), ...tap(300)])).toBe(1);
    expect(fires([...tap(0), ...tap(150), ...tap(300), ...tap(450)])).toBe(2);
  });
});
