import { useEffect, useState } from "react";

const DIFF_REVISION_INTERVAL_MS = 15_000;

interface AppliedRevision<T> {
  readonly scope: string;
  readonly value: T;
  readonly at: number;
}

/**
 * Follows `value` at most once per interval, always landing on the latest one; a new
 * `scope` follows at once. An agent's every edit would otherwise rerun a whole git diff.
 */
export function useThrottledRevision<T>(
  value: T,
  scope: string,
  intervalMs = DIFF_REVISION_INTERVAL_MS,
): T {
  const [applied, setApplied] = useState<AppliedRevision<T>>(() => ({ scope, value, at: 0 }));
  const current = applied.scope === scope ? applied : { scope, value, at: 0 };
  if (current !== applied) setApplied(current);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer is the external clock the revision waits on
  useEffect(() => {
    if (Object.is(current.value, value)) return;
    const timer = setTimeout(
      () => setApplied({ scope, value, at: Date.now() }),
      Math.max(0, current.at + intervalMs - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [current, value, scope, intervalMs]);
  return current.value;
}
