// @effect-diagnostics nodeBuiltinImport:off - the fixture repo is real git on disk.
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

const isIgnored = (cwd: string, file: string) =>
  NodeChildProcess.spawnSync("git", ["check-ignore", "-q", file], { cwd }).status === 0;

describe("agent context", () => {
  it.effect("keeps the project's notes out of git in its checkout and every worktree", () =>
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

      const notesDir = yield* context.prepareNotesDir(root);
      yield* context.prepareNotesDir(root);
      assert.equal(notesDir, NodePath.join(root, ".context"));
      NodeFS.writeFileSync(NodePath.join(root, ".context", "memory.md"), "remember");
      assert.equal(git(root, "status", "--porcelain"), "");
      assert.isTrue(isIgnored(worktree, ".context/memory.md"));
      const exclude = NodeFS.readFileSync(NodePath.join(root, ".git", "info", "exclude"), "utf8");
      assert.equal(exclude.split("\n").filter((line) => line === ".context/").length, 1);

      const inWorktree = context.withAgentContext({
        workspace: undefined,
        cwd: worktree,
        notesDir,
        assignedWorktree: true,
      });
      assert.deepEqual(inWorktree?.extraRoots, [NodePath.join(root, ".context")]);
      const inCheckout = context.withAgentContext({
        workspace: undefined,
        cwd: root,
        notesDir,
        assignedWorktree: false,
      });
      assert.deepEqual(inCheckout?.extraRoots, []);
      assert.isNull(yield* context.prepareNotesDir(NodePath.join(root, "missing")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
