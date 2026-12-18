import type { ThreadLinkedPullRequest, ThreadPullRequestLink } from "@t3tools/contracts";

import { parseUrl } from "../url.ts";

type Links = ReadonlyArray<ThreadPullRequestLink>;

export interface BranchAssociatedThread {
  readonly branch?: string | null | undefined;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly pullRequests?: Links | undefined;
}

interface BranchKey {
  readonly host: string | undefined;
  readonly repository: string;
  readonly number: number;
}

const NO_LINKS: Links = [];

const keyOf = (pullRequest: ThreadLinkedPullRequest | ThreadPullRequestLink): BranchKey => ({
  host: parseUrl(pullRequest.url)?.host,
  repository: pullRequest.repository.toLowerCase(),
  number: pullRequest.number,
});

function branchKey(thread: BranchAssociatedThread, links: Links): BranchKey | null {
  if (thread.branchPullRequest != null) return keyOf(thread.branchPullRequest);
  const created = links.findLast(
    (link) =>
      link.source === "created" &&
      (link.snapshot === null || link.snapshot.headBranch === thread.branch),
  );
  return created === undefined ? null : keyOf(created);
}

function selector(keep: (link: ThreadPullRequestLink, branchLink: boolean) => boolean) {
  const cache = new WeakMap<Links, { readonly branch: string; readonly selected: Links }>();
  return (thread: BranchAssociatedThread): Links => {
    const links = thread.pullRequests ?? NO_LINKS;
    if (thread.branch == null || links.length === 0) return links;
    const key = branchKey(thread, links);
    const cacheKey = key === null ? "" : `${key.repository}#${key.number}@${key.host}`;
    const cached = cache.get(links);
    if (cached !== undefined && cached.branch === cacheKey) return cached.selected;
    const isBranchLink = (link: ThreadPullRequestLink) =>
      key !== null &&
      key.host !== undefined &&
      link.number === key.number &&
      link.repository.toLowerCase() === key.repository &&
      parseUrl(link.url)?.host === key.host;
    const kept = links.filter(
      (link) => link.source !== "stack-dismissed" && keep(link, isBranchLink(link)),
    );
    const selected = kept.length === links.length ? links : kept.length === 0 ? NO_LINKS : kept;
    cache.set(links, { branch: cacheKey, selected });
    return selected;
  };
}

export const branchPullRequestLinks = selector((_link, branchLink) => branchLink);

export const searchedPullRequestLinks = selector(
  (link, branchLink) => branchLink || link.source === "manual",
);

export const listedPullRequestLinks = selector(
  (link, branchLink) => branchLink || link.source === "manual" || link.watch !== undefined,
);

export const referencedPullRequest = (thread: BranchAssociatedThread) =>
  (thread.branch == null ? thread.linkedPullRequest : null) ?? thread.branchPullRequest ?? null;
