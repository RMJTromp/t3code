import type { FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDiffFileTreeUpdates,
  collectDirectoryPaths,
  diffFileTreeEntries,
  diffFileTreeModel,
} from "./diffFileTree.logic";

function file(
  type: FileDiffMetadata["type"],
  name: string,
  prevName = name,
  hunks: ReadonlyArray<{ additionLines: number; deletionLines: number }> = [],
  cacheKey?: string,
): FileDiffMetadata {
  return { type, name, prevName, hunks, cacheKey } as unknown as FileDiffMetadata;
}

describe("diffFileTreeEntries line counts", () => {
  it("adds up a file's hunks, prefers the source's own counts, and leaves loading files blank", () => {
    const entries = diffFileTreeEntries(
      [
        file("change", "src/a.ts", "src/a.ts", [
          { additionLines: 3, deletionLines: 1 },
          { additionLines: 2, deletionLines: 0 },
        ]),
        file("change", "src/b.ts", "src/b.ts", [], "b:pending"),
        file("change", "src/c.ts", "src/c.ts", [], "c:pending"),
        file("rename-pure", "src/d.ts", "src/old-d.ts"),
      ],
      new Map([["src/c.ts", { additions: 40, deletions: 7 }]]),
    );

    expect(entries).toEqual([
      { path: "src/a.ts", status: "modified", stat: { additions: 5, deletions: 1 } },
      { path: "src/b.ts", status: "modified" },
      { path: "src/c.ts", status: "modified", stat: { additions: 40, deletions: 7 } },
      { path: "src/d.ts", status: "renamed" },
    ]);
  });
});

describe("buildDiffFileTreeUpdates", () => {
  it("adds a new file's directories before the file", () => {
    expect(buildDiffFileTreeUpdates(["README.md"], ["README.md", "src/lib/a.ts"])).toEqual([
      { type: "add", path: "src/" },
      { type: "add", path: "src/lib/" },
      { type: "add", path: "src/lib/a.ts" },
    ]);
  });
});

describe("collectDirectoryPaths", () => {
  it("lists each parent directory once, in first-seen order", () => {
    expect(collectDirectoryPaths(["README.md", "src/lib/a.ts", "src/b.ts", "docs/x.md"])).toEqual([
      "src/",
      "src/lib/",
      "docs/",
    ]);
  });
});

describe("diffFileTreeModel", () => {
  it("keeps conflict-free paths as they are", () => {
    const paths = ["src/a.ts", "README.md"];
    expect(diffFileTreeModel(paths).paths).toBe(paths);
  });

  it("aliases a file that shares a directory's path away from names in other directories", () => {
    const model = diffFileTreeModel(["docs", "docs/a.md", "lib/DOCS\u200b"]);
    expect(model.paths[0]).toBe("docs\u200b\u200b");
    expect(model.selectionPath("docs\u200b\u200b")).toBe("docs");
  });
});
