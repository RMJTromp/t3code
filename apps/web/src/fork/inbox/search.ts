import type {
  EnvironmentId,
  InboxItemKind,
  InboxScope,
  IssueBucket,
  ProjectId,
} from "@t3tools/contracts";

export interface InboxSearch {
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly tab: InboxItemKind;
  readonly scope: InboxScope;
  /** Pull requests have no in-progress view; theirs are open or done. */
  readonly view: IssueBucket;
  readonly attention?: true | undefined;
  readonly q?: string | undefined;
  readonly item?: number | undefined;
}

const text = (value: unknown) =>
  typeof value === "string" && value.length > 0 ? value : undefined;

function viewFromUrl(raw: Record<string, unknown>): IssueBucket {
  if (raw.view === "done") return "done";
  return raw.view === "inProgress" && raw.tab === "issue" ? "inProgress" : "open";
}

export function inboxSearchFromUrl(raw: Record<string, unknown>): InboxSearch {
  const item = Number(raw.item);
  const environmentId = text(raw.environmentId);
  const projectId = text(raw.projectId);
  const q = text(raw.q);
  return {
    ...(environmentId === undefined ? {} : { environmentId: environmentId as EnvironmentId }),
    ...(projectId === undefined ? {} : { projectId: projectId as ProjectId }),
    tab: raw.tab === "issue" ? "issue" : "pullRequest",
    scope: raw.scope === "all" ? "all" : "mine",
    view: viewFromUrl(raw),
    ...(raw.attention === true || raw.attention === "true" ? { attention: true as const } : {}),
    ...(q === undefined ? {} : { q }),
    ...(Number.isInteger(item) && item > 0 ? { item } : {}),
  };
}
