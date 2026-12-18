import type { ThreadLinkedPullRequest, ThreadPullRequestLink } from "@t3tools/contracts";

import { parseUrl } from "../url.ts";

type Links = ReadonlyArray<ThreadPullRequestLink>;

export interface BranchAssociatedThread {
  readonly branch?: string | null | undefined;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly pullRequests?: Links | undefined;
}

const NO_LINKS: Links = [];

function selector(keep: (link: ThreadPullRequestLink, branchLink: boolean) => boolean) {
  const cache = new WeakMap<Links, { readonly branch: string; readonly selected: Links }>();
  return (thread: BranchAssociatedThread): Links => {
    const links = thread.pullRequests ?? NO_LINKS;
    if (thread.branch == null || links.length === 0) return links;
    const branch = thread.branchPullRequest ?? null;
    const branchHost = branch === null ? undefined : parseUrl(branch.url)?.host;
    const branchKey =
      branch === null ? "" : `${branch.repository.toLowerCase()}#${branch.number}@${branchHost}`;
    const cached = cache.get(links);
    if (cached !== undefined && cached.branch === branchKey) return cached.selected;
    const isBranchLink = (link: ThreadPullRequestLink) =>
      branch !== null &&
      branchHost !== undefined &&
      link.number === branch.number &&
      link.repository.toLowerCase() === branch.repository.toLowerCase() &&
      parseUrl(link.url)?.host === branchHost;
    const kept = links.filter(
      (link) => link.source !== "stack-dismissed" && keep(link, isBranchLink(link)),
    );
    const selected = kept.length === links.length ? links : kept.length === 0 ? NO_LINKS : kept;
    cache.set(links, { branch: branchKey, selected });
    return selected;
  };
}

/** A thread on a branch shows that branch's pull request, never one an agent only touched. */
export const branchPullRequestLinks = selector((_link, branchLink) => branchLink);

/** Search also finds the pull requests a person linked by hand. */
export const searchedPullRequestLinks = selector(
  (link, branchLink) => branchLink || link.source === "manual",
);

/** The linked items list also keeps hand links and pull requests being watched. */
export const listedPullRequestLinks = selector(
  (link, branchLink) => branchLink || link.source === "manual" || link.watch !== undefined,
);
