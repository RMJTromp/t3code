import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";

export function connectedEnvironmentSeeds(environmentId: EnvironmentId) {
  const catalog: EnvironmentCatalogState = {
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          target: new BearerConnectionTarget({
            environmentId,
            connectionId: environmentId,
            label: environmentId,
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  };
  return [
    [connectionAtomRuntime, AsyncResult.success(Context.empty() as never)],
    [environmentCatalog.catalogAtom, AsyncResult.success(catalog)],
  ] as const;
}
