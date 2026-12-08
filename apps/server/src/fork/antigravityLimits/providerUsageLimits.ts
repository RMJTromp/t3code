import type { ServerProviderModel, ServerProviderUsageLimits } from "@t3tools/contracts";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";

export type ReadAntigravityUsageLimits = (
  models: ReadonlyArray<ServerProviderModel>,
) => Effect.Effect<ServerProviderUsageLimits>;

/** The health check rebuilds the snapshot from the draft, so a reading lives there to survive it. */
export const forkCheckAntigravityUsageLimits = Effect.fn("forkCheckAntigravityUsageLimits")(
  function* <State extends { readonly draft: ServerProviderDraft }>(
    metadata: SubscriptionRef.SubscriptionRef<State>,
    read: ReadAntigravityUsageLimits,
  ) {
    const before = yield* SubscriptionRef.get(metadata);
    const probed = yield* read(before.draft.models);
    yield* SubscriptionRef.update(metadata, (state) =>
      state.draft.auth.status === "unauthenticated"
        ? state
        : {
            ...state,
            draft: {
              ...state.draft,
              usageLimits:
                resolveUsageLimitsAfterProbe({ published: state.draft.usageLimits, probed }) ??
                probed,
            },
          },
    );
    return probed;
  },
);

export function forkWithoutUsageLimits(draft: ServerProviderDraft): ServerProviderDraft {
  const { usageLimits: _signedOutAccount, ...rest } = draft;
  return rest;
}
