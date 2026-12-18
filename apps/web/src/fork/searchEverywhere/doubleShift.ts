export const DOUBLE_SHIFT_INTERVAL_MS = 500;

type ShiftKeyEvent = Pick<
  KeyboardEvent,
  "key" | "repeat" | "isComposing" | "altKey" | "ctrlKey" | "metaKey" | "timeStamp"
>;

export interface DoubleShiftDetector {
  readonly keyDown: (event: ShiftKeyEvent) => void;
  readonly keyUp: (event: ShiftKeyEvent) => boolean;
  readonly reset: () => void;
}

export function createDoubleShiftDetector(
  intervalMs = DOUBLE_SHIFT_INTERVAL_MS,
): DoubleShiftDetector {
  let pressedAt: number | null = null;
  let lastTapEndedAt: number | null = null;

  const reset = () => {
    pressedAt = null;
    lastTapEndedAt = null;
  };

  return {
    reset,
    keyDown: (event) => {
      const soloShift =
        event.key === "Shift" &&
        !event.repeat &&
        !event.isComposing &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey;
      if (!soloShift) {
        reset();
        return;
      }
      if (lastTapEndedAt !== null && event.timeStamp - lastTapEndedAt > intervalMs) {
        lastTapEndedAt = null;
      }
      pressedAt = event.timeStamp;
    },
    keyUp: (event) => {
      if (event.key !== "Shift" || pressedAt === null) return false;
      const tapped = event.timeStamp - pressedAt <= intervalMs;
      pressedAt = null;
      if (!tapped) {
        lastTapEndedAt = null;
        return false;
      }
      if (lastTapEndedAt === null) {
        lastTapEndedAt = event.timeStamp;
        return false;
      }
      lastTapEndedAt = null;
      return true;
    },
  };
}

export function installDoubleShift(
  target: Window,
  onDoubleShift: (event: KeyboardEvent) => void,
): () => void {
  const detector = createDoubleShiftDetector();
  const onKeyDown = (event: KeyboardEvent) => detector.keyDown(event);
  const onKeyUp = (event: KeyboardEvent) => {
    if (detector.keyUp(event)) onDoubleShift(event);
  };
  const onReset = () => detector.reset();
  target.addEventListener("keydown", onKeyDown, true);
  target.addEventListener("keyup", onKeyUp, true);
  target.addEventListener("pointerdown", onReset, true);
  target.addEventListener("blur", onReset);
  return () => {
    target.removeEventListener("keydown", onKeyDown, true);
    target.removeEventListener("keyup", onKeyUp, true);
    target.removeEventListener("pointerdown", onReset, true);
    target.removeEventListener("blur", onReset);
  };
}
