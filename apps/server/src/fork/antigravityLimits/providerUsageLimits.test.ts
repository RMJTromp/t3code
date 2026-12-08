import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AntigravitySettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { makeAntigravityProvider } from "../../provider/AntigravityProvider.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import * as ServerSettings from "../../serverSettings.ts";

const decodeSettings = Schema.decodeSync(AntigravitySettings);
const instanceId = ProviderInstanceId.make("antigravity-test");
const driver = ProviderDriverKind.make("antigravity");

const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-antigravity-limits-test-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

const limits: ServerProviderUsageLimits = {
  checkedAt: "2026-12-02T15:30:00.000Z",
  windows: [
    {
      id: "gemini-weekly",
      kind: "weekly",
      label: "Weekly · Gemini",
      usedPercent: 16,
      resetsAt: "2026-12-08T07:38:11.000Z",
    },
  ],
};

describe("Antigravity usage limits", () => {
  it.effect("keep through health checks and leave with the signed-out account", () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0);
      const provider = yield* makeAntigravityProvider(decodeSettings({ enabled: true }), {
        stampIdentity: (snapshot) => Effect.succeed({ ...snapshot, instanceId, driver }),
        probe: Effect.succeed({
          protocolVersion: 1,
          agentCapabilities: {},
          authMethods: [],
          agentInfo: { name: "antigravity-acp", version: "1.5.18" },
        }),
        supportsTextGeneration: Effect.succeed(false),
        readUsageLimits: () => Ref.update(reads, (count) => count + 1).pipe(Effect.as(limits)),
      });
      yield* provider.snapshot.refresh;
      yield* provider.snapshot.refreshUsage!;
      expect(yield* Ref.get(reads)).toBe(1);

      const checked = yield* provider.snapshot.refresh;
      expect(checked.usageLimits?.windows).toEqual(limits.windows);

      yield* provider.onSignedOut;
      const signedOut = yield* provider.snapshot.refresh;
      expect(signedOut.usageLimits).toBeUndefined();
    }).pipe(Effect.provide(layerTest)),
  );
});
