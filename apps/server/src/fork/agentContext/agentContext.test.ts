// oxlint-disable effecttsgo/node-builtin-import -- the fixture repo is real git on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeAgentContext } from "./agentContext.ts";

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("agent context", () => {
  it.effect("gives each worktree its own notes, kept out of git", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-notes-"));
      git(root, "init", "--initial-branch=main");
      git(
        root,
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=T",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      );
      const worktree = NodePath.join(root, "..", `${NodePath.basename(root)}-oslo`);
      git(root, "worktree", "add", "-b", "oslo", worktree);
      const context = yield* makeAgentContext;

      const worktreeNotes = yield* context.prepareNotesDir(worktree);
      const checkoutNotes = yield* context.prepareNotesDir(root);
      assert.equal(worktreeNotes, NodePath.join(worktree, ".context"));
      assert.equal(checkoutNotes, NodePath.join(root, ".context"));
      NodeFS.writeFileSync(NodePath.join(worktree, ".context", "plan.md"), "oslo plan");
      assert.equal(git(worktree, "status", "--porcelain"), "");
      assert.equal(git(root, "status", "--porcelain"), "");
      assert.deepEqual(NodeFS.readdirSync(NodePath.join(root, ".context")), []);
      const exclude = NodeFS.readFileSync(NodePath.join(root, ".git", "info", "exclude"), "utf8");
      assert.equal(exclude.split("\n").filter((line) => line === ".context/").length, 1);
      assert.isNull(yield* context.prepareNotesDir(NodePath.join(root, "missing")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
