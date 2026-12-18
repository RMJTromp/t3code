import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import * as ProcessRunner from "../../processRunner.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import { runWorkspaceScript } from "./WorkspaceScriptRunner.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(
  node,
  ProcessRunner.layer.pipe(Layer.provide(node)),
  NodePtyAdapter.layer.pipe(Layer.provide(node)),
);

it.layer(services, { excludeTestServices: true })("workspace scripts", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "finish when the shell is slow to start",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workspace-script-" });
        const env = { PATH: "/usr/bin:/bin", HOME: cwd, SHELL: "/bin/sh" };
        const realPty = yield* PtyAdapter.PtyAdapter;
        const realRunner = yield* ProcessRunner.ProcessRunner;
        const pausedShells = new Set<number>();
        const startsPaused = PtyAdapter.PtyAdapter.of({
          spawn: (input) =>
            realPty.spawn(input).pipe(
              Effect.tap(({ pid }) =>
                Effect.sync(() => {
                  process.kill(pid, "SIGSTOP");
                  pausedShells.add(pid);
                }),
              ),
            ),
        });
        const resumesShellAfterProbe = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            realRunner.run(input).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  for (const pid of pausedShells) process.kill(pid, "SIGCONT");
                  pausedShells.clear();
                }),
              ),
            ),
        });
        const terminals = yield* TerminalManager.makeWithOptions({
          logsDir: path.join(cwd, "logs"),
          env,
          shellResolver: () => "/bin/sh",
          ptyAdapter: startsPaused,
        }).pipe(Effect.provideService(ProcessRunner.ProcessRunner, resumesShellAfterProbe));
        const runs = yield* Effect.forEach([1, 2, 3, 4, 5], (run) => {
          let output = "";
          return runWorkspaceScript({
            threadId: `thread-${run}`,
            terminalId: "workspace-setup",
            command: "#!/bin/sh\necho ran\nexit 3",
            cwd,
            env: {},
            onOutput: (text) => {
              output += text;
            },
          }).pipe(
            Effect.provideService(TerminalManager.TerminalManager, terminals),
            Effect.provideService(HostProcess.Environment, env),
            Effect.map(({ exitCode }) => ({ exitCode, ran: output.includes("ran\n") })),
          );
        });
        expect(runs).toEqual(runs.map(() => ({ exitCode: 3, ran: true })));
      }).pipe(Effect.scoped),
  );
});
