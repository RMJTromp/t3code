import type { EnvironmentId } from "@t3tools/contracts";

type IssueWriteListener = (environmentId: EnvironmentId) => void;

const listeners = new Set<IssueWriteListener>();

/** Upstream's issue state calls this, so it imports nothing of the inbox itself. */
export function forkIssueWritten(environmentId: EnvironmentId): void {
  for (const listener of listeners) listener(environmentId);
}

export function onIssueWritten(listener: IssueWriteListener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
