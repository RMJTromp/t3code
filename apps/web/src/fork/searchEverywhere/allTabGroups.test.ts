import { describe, expect, it } from "vite-plus/test";

import { trimmedMatchLine } from "./allTabGroups";

describe("trimmedMatchLine", () => {
  it("keeps the highlight on the matched text after dropping indentation", () => {
    const lineContent = "    const workspace = load();";
    const start = lineContent.indexOf("workspace");
    const line = trimmedMatchLine({
      lineContent,
      matchRanges: [{ start, end: start + "workspace".length }],
    });
    const [range] = line.ranges;
    expect(line.text).toBe("const workspace = load();");
    expect(line.text.slice(range![0], range![1])).toBe("workspace");
  });

  it("drops ranges that only covered whitespace and clamps ones past the trimmed end", () => {
    const line = trimmedMatchLine({
      lineContent: "\tfoo  ",
      matchRanges: [
        { start: 0, end: 1 },
        { start: 3, end: 6 },
      ],
    });
    expect(line.text).toBe("foo");
    expect(line.ranges).toEqual([[2, 3]]);
  });
});
