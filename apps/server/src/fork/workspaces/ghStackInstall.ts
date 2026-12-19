import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../../processRunner.ts";

const GH_STACK_REPOSITORY = "github/gh-stack";

const hasGhStack = (extensionList: string): boolean =>
  extensionList
    .split("\n")
    .some((line) => line.split("\t")[1]?.trim().toLowerCase() === GH_STACK_REPOSITORY);

/** Installs gh-stack, or upgrades it, on the machine running the server; never blocks startup. */
const ensureGhStack = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const gh = (args: ReadonlyArray<string>, timeout: Duration.Input) =>
    runner.run({ command: "gh", args, env: { GH_PROMPT_DISABLED: "1" }, timeout });
  const list = yield* gh(["extension", "list"], "20 seconds");
  if (list.code !== 0) return;
  const installed = hasGhStack(list.stdout);
  const result = yield* gh(
    installed ? ["extension", "upgrade", "stack"] : ["extension", "install", GH_STACK_REPOSITORY],
    "3 minutes",
  );
  if (result.code !== 0) {
    yield* Effect.logWarning(installed ? "gh-stack not upgraded" : "gh-stack not installed", {
      stderr: result.stderr.trim(),
    });
  } else if (!installed) {
    yield* Effect.logInfo("gh-stack installed");
  }
}).pipe(Effect.catchCause((cause) => Effect.logDebug("gh-stack check skipped", { cause })));

export const GhStackInstallLayer = Layer.effectDiscard(Effect.forkScoped(ensureGhStack));
