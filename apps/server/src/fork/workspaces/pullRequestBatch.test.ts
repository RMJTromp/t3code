import { assert, describe, it } from "@effect/vitest";

import { sameRepositoryBranches } from "./pullRequestBatch.ts";

const config = (entries: Record<string, string>) =>
  Object.entries(entries)
    .map(([key, value]) => `${key}\n${value}\0`)
    .join("");

describe("sameRepositoryBranches", () => {
  const remotes = {
    "remote.origin.url": "git@github.com:O/R.git",
    "remote.fork.url": "https://github.com/me/r.git",
  };

  it("leaves every branch gh would look up elsewhere to gh", () => {
    const entries = config({
      ...remotes,
      "branch.own.remote": "origin",
      "branch.own.merge": "refs/heads/own",
      "branch.pushed.remote": "fork",
      "branch.pushed.merge": "refs/heads/pushed",
      "branch.renamed.remote": "origin",
      "branch.renamed.merge": "refs/heads/other",
      "branch.checkout.remote": "origin",
      "branch.checkout.merge": "refs/pull/4/head",
      "branch.triangle.remote": "origin",
      "branch.triangle.merge": "refs/heads/triangle",
      "branch.triangle.pushremote": "fork",
    });
    const branches = ["own", "local", "pushed", "renamed", "checkout", "triangle"];

    assert.deepEqual(sameRepositoryBranches(entries, "o/r", branches), ["own", "local"]);
    assert.deepEqual(
      sameRepositoryBranches(entries + config({ "remote.pushdefault": "fork" }), "o/r", branches),
      [],
    );
  });
});
