import type {
  ServerProviderModel,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
  withUsageAccess,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ReadAntigravityUsageLimits } from "./providerUsageLimits.ts";

const USAGE_READ_TIMEOUT = Duration.seconds(30);
const UNAVAILABLE_MESSAGE = "Antigravity did not report its usage limits.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.Number,
  reset_time: Schema.optional(Schema.String),
});

const UsageGroup = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  buckets: Schema.Array(UsageBucket),
});

const UsageCommandOutput = Schema.Struct({
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({ groups: Schema.Array(UsageGroup) }),
  }),
});

const decodeUsageCommandOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(UsageCommandOutput),
);

const WINDOWS: Record<
  string,
  {
    readonly kind: ServerProviderUsageWindow["kind"];
    readonly label: string;
    readonly mins: number;
  }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

function groupModelIds(
  group: typeof UsageGroup.Type,
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<string> | undefined {
  const listed = new Set(
    (group.description?.replace(/^[^:]*:/, "") ?? "")
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
  const slugs = models
    .filter((model) => listed.has(model.name.toLowerCase()))
    .map((model) => model.slug);
  return slugs.length > 0 ? slugs : undefined;
}

function resetTime(value: string | undefined): string | undefined {
  return DateTime.make(value ?? "").pipe(
    Option.filter((time) => DateTime.toEpochMillis(time) > 0),
    Option.map(DateTime.formatIso),
    Option.getOrUndefined,
  );
}

/** Each group shares a session and a weekly bucket; a group's bars hold back only its own models. */
export function parseAntigravityUsageOutput(
  stdout: string,
  checkedAt: string,
  models: ReadonlyArray<ServerProviderModel>,
): ServerProviderUsageLimits | undefined {
  const output = decodeUsageCommandOutput(stdout.trim());
  if (Option.isNone(output)) return undefined;
  const windows: Array<ServerProviderUsageWindow> = [];
  for (const group of output.value.command.data.groups) {
    const groupName = group.name.replace(/\s+models$/i, "").trim() || group.name;
    const modelIds = groupModelIds(group, models);
    for (const bucket of group.buckets) {
      if (!Number.isFinite(bucket.remaining_fraction)) continue;
      const known = WINDOWS[bucket.window ?? ""];
      const resetsAt = resetTime(bucket.reset_time);
      windows.push({
        id: bucket.id,
        kind: known?.kind ?? "other",
        label: `${known?.label ?? bucket.name?.trim() ?? "Quota"} · ${groupName}`,
        usedPercent: clampPercent((1 - bucket.remaining_fraction) * 100),
        ...(modelIds ? { modelIds } : {}),
        ...(resetsAt ? { resetsAt } : {}),
        ...(known ? { windowDurationMins: known.mins } : {}),
      });
    }
  }
  return windows.length > 0 ? makeUsageLimits({ checkedAt, windows }) : undefined;
}

interface UsageSpawn {
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

const unavailableUsageLimits = Effect.map(DateTime.now, (now) =>
  makeUnavailableUsageLimits({
    checkedAt: DateTime.formatIso(now),
    reason: "probeFailed",
    message: UNAVAILABLE_MESSAGE,
  }),
);

/** agy's own `/usage` command reads the quota; T3 never calls Google's internal APIs itself. */
const readAntigravityUsageLimits = Effect.fn("readAntigravityUsageLimits")(function* (input: {
  readonly spawn: UsageSpawn;
  readonly models: ReadonlyArray<ServerProviderModel>;
}) {
  const command = ChildProcess.make(
    input.spawn.command,
    ["-p", "/usage", "--output-format", "json"],
    {
      cwd: input.spawn.cwd,
      env: input.spawn.env,
      extendEnv: false,
      shell: false,
      stdin: "ignore",
    },
  );
  const result = yield* spawnAndCollect(input.spawn.command, command).pipe(
    Effect.timeoutOption(USAGE_READ_TIMEOUT),
    Effect.option,
  );
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const stdout = Option.flatten(result).pipe(
    Option.filter((output) => output.code === 0),
    Option.map((output) => output.stdout),
  );
  const limits = Option.isSome(stdout)
    ? parseAntigravityUsageOutput(stdout.value, checkedAt, input.models)
    : undefined;
  return limits ?? (yield* unavailableUsageLimits);
});

export const makeAntigravityUsageReader =
  <E>(input: {
    readonly usageAccess: Effect.Effect<boolean> | undefined;
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly prepareSpawn: Effect.Effect<UsageSpawn, E, Scope.Scope>;
  }): ReadAntigravityUsageLimits =>
  (models) =>
    withUsageAccess(
      input.usageAccess ?? Effect.succeed(false),
      input.prepareSpawn.pipe(
        Effect.flatMap((spawn) => readAntigravityUsageLimits({ spawn, models })),
        Effect.catch(() => unavailableUsageLimits),
        Effect.scoped,
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
      ),
    );
