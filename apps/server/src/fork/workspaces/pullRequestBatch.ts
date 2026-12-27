import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const GhPullRequestState = Schema.Struct({
  number: Schema.optionalKey(Schema.Number),
  url: Schema.optionalKey(Schema.String),
  state: Schema.String,
  isDraft: Schema.Boolean,
  mergedAt: Schema.NullOr(Schema.String),
  baseRefName: Schema.String,
  headRefName: Schema.optionalKey(Schema.String),
  closingIssuesReferences: Schema.optionalKey(
    Schema.Array(Schema.Struct({ number: Schema.Number })),
  ),
});
export type GhPullRequestState = typeof GhPullRequestState.Type;

export const HEAD_CONFIG_PATTERN =
  "^(remote\\..*\\.(url|pushurl)|branch\\..*\\.(remote|merge|pushremote)|remote\\.pushdefault|push\\.default)$";

/** Branches `gh pr view` looks up in `repository` itself under their own name; the rest are left to it. */
export const sameRepositoryBranches = (
  config: string,
  repository: string,
  branches: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const values = new Map<string, string>();
  for (const entry of config.split("\0")) {
    const newline = entry.indexOf("\n");
    if (newline > 0) values.set(entry.slice(0, newline), entry.slice(newline + 1));
  }
  const pushDefault = values.get("push.default");
  if (values.has("remote.pushdefault") || (pushDefault !== undefined && pushDefault !== "simple")) {
    return [];
  }
  const isRepository = (remote: string | undefined) => {
    if (remote === undefined || remote === ".") return true;
    const url = values.get(`remote.${remote}.url`);
    const parsed = url === undefined ? null : parseGitRemoteRepository(url);
    return (
      !values.has(`remote.${remote}.pushurl`) &&
      parsed?.host === "github.com" &&
      parsed.path === repository.toLowerCase()
    );
  };
  return branches.filter((branch) => {
    const merge = values.get(`branch.${branch}.merge`);
    return (
      !values.has(`branch.${branch}.pushremote`) &&
      (merge === undefined || merge === `refs/heads/${branch}`) &&
      isRepository(values.get(`branch.${branch}.remote`))
    );
  });
};

export const pullRequestsQuery = (count: number): string => {
  const indexes = Array.from({ length: count }, (_, index) => index);
  return `query($owner: String!, $name: String!, ${indexes.map((index) => `$h${index}: String!`).join(", ")}) { repository(owner: $owner, name: $name) { defaultBranchRef { name } ${indexes
    .map(
      (index) =>
        `h${index}: pullRequests(headRefName: $h${index}, first: 30, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number url state isDraft mergedAt baseRefName headRefName isCrossRepository closingIssuesReferences(first: 100) { nodes { number } } } }`,
    )
    .join(" ")} } }`;
};

const PullRequestNode = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  state: Schema.String,
  isDraft: Schema.Boolean,
  mergedAt: Schema.NullOr(Schema.String),
  baseRefName: Schema.String,
  headRefName: Schema.String,
  isCrossRepository: Schema.Boolean,
  closingIssuesReferences: Schema.NullOr(
    Schema.Struct({
      nodes: Schema.NullOr(Schema.Array(Schema.NullOr(Schema.Struct({ number: Schema.Number })))),
    }),
  ),
});
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.NullOr(
        Schema.Struct({ repository: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)) }),
      ),
    }),
  ),
);
const decodeConnection = Schema.decodeUnknownOption(
  Schema.Struct({ nodes: Schema.NullOr(Schema.Array(Schema.NullOr(PullRequestNode))) }),
);
const decodeDefaultBranch = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));

/** A branch missing from the answer is left out, so the caller asks `gh pr view` instead. */
export const pullRequestsOf = (
  stdout: string,
  branches: ReadonlyArray<string>,
): ReadonlyMap<string, GhPullRequestState | null> => {
  const repository = Option.getOrNull(decodeAnswer(stdout))?.data?.repository;
  if (repository == null) return new Map();
  const defaultBranch = Option.getOrNull(decodeDefaultBranch(repository.defaultBranchRef))?.name;
  const found = new Map<string, GhPullRequestState | null>();
  branches.forEach((branch, index) => {
    const connection = Option.getOrNull(decodeConnection(repository[`h${index}`]));
    if (connection === null) return;
    const candidates = (connection.nodes ?? []).flatMap((node) =>
      node !== null &&
      node.headRefName === branch &&
      !node.isCrossRepository &&
      (node.state === "OPEN" || branch !== defaultBranch)
        ? [node]
        : [],
    );
    const pick = candidates.find((node) => node.state === "OPEN") ?? candidates[0];
    if (pick === undefined) return found.set(branch, null);
    const { closingIssuesReferences, ...rest } = pick;
    found.set(branch, {
      ...rest,
      closingIssuesReferences: (closingIssuesReferences?.nodes ?? []).flatMap((issue) =>
        issue === null ? [] : [issue],
      ),
    });
  });
  return found;
};
