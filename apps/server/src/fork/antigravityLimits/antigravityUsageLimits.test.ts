import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "@effect/vitest";

import { parseAntigravityUsageOutput } from "./antigravityUsageLimits.ts";

const checkedAt = "2026-12-02T15:30:00.000Z";
const now = Date.parse(checkedAt);

const models = [
  { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
  { slug: "gemini-4-carbon", name: "Gemini 4 Carbon", isCustom: false, capabilities: null },
  { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
] as unknown as ServerProvider["models"];

function agyUsageOutput(geminiWeeklyRemaining: number) {
  return JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    response: "Gemini Models\tWeekly Limit Remaining\t84%\t2026-12-08T07:38:11Z\n",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        description: "Within each group, models share a weekly limit and a 5-hour limit.",
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: geminiWeeklyRemaining,
                reset_time: "2026-12-08T07:38:11Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.8531452417373657,
                reset_time: "2026-12-02T15:59:36Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });
}

function antigravityProvider(stdout: string): ServerProvider {
  const usageLimits = parseAntigravityUsageOutput(stdout, checkedAt, models);
  return {
    driver: ProviderDriverKind.make("antigravity"),
    ...(usageLimits ? { usageLimits } : {}),
  } as ServerProvider;
}

describe("parseAntigravityUsageOutput", () => {
  it("reads agy's usage groups as session and weekly bars", () => {
    const limits = parseAntigravityUsageOutput(
      agyUsageOutput(0.8383367657661438),
      checkedAt,
      models,
    );
    expect(limits?.windows).toEqual([
      {
        id: "3p-5h",
        kind: "session",
        label: "Session · Claude and GPT",
        usedPercent: 0,
        modelIds: ["claude-opus-5-5"],
        windowDurationMins: 300,
      },
      {
        id: "gemini-5h",
        kind: "session",
        label: "Session · Gemini",
        usedPercent: expect.closeTo(14.69, 2),
        modelIds: ["gemini-4-neon", "gemini-4-carbon"],
        resetsAt: "2026-12-02T15:59:36.000Z",
        windowDurationMins: 300,
      },
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Weekly · Gemini",
        usedPercent: expect.closeTo(16.17, 2),
        modelIds: ["gemini-4-neon", "gemini-4-carbon"],
        resetsAt: "2026-12-08T07:38:11.000Z",
        windowDurationMins: 10080,
      },
    ]);
  });

  it("a spent Gemini quota holds back Gemini models but not Claude", () => {
    const provider = antigravityProvider(agyUsageOutput(0));
    expect(exhaustedUsageWindow(provider, now, "gemini-4-neon")?.id).toBe("gemini-weekly");
    expect(exhaustedUsageWindow(provider, now, "claude-opus-5-5")).toBeUndefined();
  });

  it("reports nothing when agy prints something other than its usage command", () => {
    for (const stdout of [
      "",
      "Please sign in with Google to continue.",
      JSON.stringify({ status: "ERROR", response: "not signed in" }),
      JSON.stringify({ command: { name: "usage", data: { groups: [] } } }),
    ]) {
      expect(parseAntigravityUsageOutput(stdout, checkedAt, models)).toBeUndefined();
    }
  });
});
