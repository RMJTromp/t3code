import type { PullRequestState, WorkspaceStack, WorkspaceStackLayer } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A stack gh-stack tracks in `<git-common-dir>/gh-stack`, bottom layer first. */
export interface LocalStack {
  readonly trunk: string;
  readonly branches: ReadonlyArray<string>;
  /** The parent commit each branch was last rebased onto. */
  readonly bases: ReadonlyMap<string, string>;
}

const StackFile = Schema.Struct({
  stacks: Schema.Array(
    Schema.Struct({
      trunk: Schema.Struct({ branch: Schema.String }),
      branches: Schema.Array(
        Schema.Struct({ branch: Schema.String, base: Schema.optionalKey(Schema.String) }),
      ),
    }),
  ),
});
const decodeStackFile = Schema.decodeUnknownOption(Schema.fromJsonString(StackFile));

export const localStacksOf = (text: string): ReadonlyArray<LocalStack> =>
  Option.match(decodeStackFile(text), {
    onNone: () => [],
    onSome: ({ stacks }) =>
      stacks.map((stack) => ({
        trunk: stack.trunk.branch,
        branches: stack.branches.map(({ branch }) => branch),
        bases: new Map(
          stack.branches.flatMap(({ branch, base }) =>
            base === undefined ? [] : [[branch, base]],
          ),
        ),
      })),
  });

/** gh-stack refuses to guess when a branch is in two stacks, and so does this. */
export const localStackOf = (
  stacks: ReadonlyArray<LocalStack>,
  branch: string,
): LocalStack | null => {
  const found = stacks.filter((stack) => stack.branches.includes(branch));
  return found.length === 1 ? found[0]! : null;
};

const StackView = Schema.Struct({
  branches: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      isMerged: Schema.Boolean,
      pr: Schema.optionalKey(Schema.Struct({ number: Schema.Number, state: Schema.String })),
    }),
  ),
});
export type StackView = typeof StackView.Type;
export const decodeStackView = Schema.decodeUnknownOption(Schema.fromJsonString(StackView));

const viewState = (branch: StackView["branches"][number]): PullRequestState =>
  branch.isMerged || branch.pr?.state === "MERGED" ? "merged" : "open";

/** Layers of a tracked stack; drafts are known only for branches with a workspace. */
export const localStackLayers = (
  stack: LocalStack,
  view: StackView | null,
  isDraft: (branch: string) => boolean,
): ReadonlyArray<WorkspaceStackLayer> =>
  stack.branches.map((branch) => {
    const viewed = view?.branches.find(({ name }) => name === branch);
    const number = viewed?.pr?.number;
    return {
      branch,
      pullRequest:
        viewed === undefined || number === undefined || number < 1
          ? null
          : { number, state: viewState(viewed), isDraft: isDraft(branch) },
    };
  });

const GithubStack = Schema.Struct({
  number: Schema.Number,
  baseRefName: Schema.String,
  entries: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        position: Schema.Number,
        pullRequest: Schema.Struct({
          number: Schema.Number,
          state: Schema.String,
          isDraft: Schema.Boolean,
          headRefName: Schema.String,
        }),
      }),
    ),
  }),
});
const GithubStacksAnswer = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Record(
      Schema.String,
      Schema.NullOr(Schema.Struct({ stack: Schema.NullOr(GithubStack) })),
    ),
  }),
});
const decodeGithubStacks = Schema.decodeUnknownOption(Schema.fromJsonString(GithubStacksAnswer));

/** One query asks for the stack of each pull request, under the alias `pr<number>`. */
export const githubStacksQuery = (
  repository: string,
  numbers: ReadonlyArray<number>,
): string | null => {
  const [owner, name] = repository.split("/");
  if (owner === undefined || name === undefined || numbers.length === 0) return null;
  const fields = numbers.map(
    (number) =>
      `pr${number}: pullRequest(number: ${number}) { stack { number baseRefName entries(first: 50) { nodes { position pullRequest { number state isDraft headRefName } } } } }`,
  );
  return `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields.join(" ")} } }`;
};

const githubState = (state: string): PullRequestState =>
  state === "MERGED" ? "merged" : state === "OPEN" ? "open" : "closed";

export const githubStacksOf = (text: string): ReadonlyMap<number, WorkspaceStack> =>
  Option.match(decodeGithubStacks(text), {
    onNone: () => new Map(),
    onSome: ({ data }) =>
      new Map(
        Object.entries(data.repository).flatMap(([alias, node]) => {
          const stack = node?.stack;
          const number = Number(alias.slice("pr".length));
          if (!alias.startsWith("pr") || stack == null || stack.number < 1) return [];
          const layers = stack.entries.nodes
            .toSorted((left, right) => left.position - right.position)
            .map(({ pullRequest }) => ({
              branch: pullRequest.headRefName,
              pullRequest:
                pullRequest.number < 1
                  ? null
                  : {
                      number: pullRequest.number,
                      state: githubState(pullRequest.state),
                      isDraft: pullRequest.isDraft,
                    },
            }));
          return [
            [
              number,
              { tracked: "github", number: stack.number, trunk: stack.baseRefName, layers },
            ] as const,
          ];
        }),
      ),
  });

/** The nearest layer below that has not merged, else the trunk. */
export const stackParent = (stack: WorkspaceStack, branch: string): string | null => {
  const index = stack.layers.findIndex((layer) => layer.branch === branch);
  if (index < 0) return null;
  for (let below = index - 1; below >= 0; below--) {
    const layer = stack.layers[below]!;
    if (layer.pullRequest?.state !== "merged") return layer.branch;
  }
  return stack.trunk;
};

export const stackKey = (stack: {
  readonly trunk: string;
  readonly layers: ReadonlyArray<{ readonly branch: string }>;
}): string => [stack.trunk, ...stack.layers.map(({ branch }) => branch)].join("\u0000");

export const sameStack = (left: WorkspaceStack | null, right: WorkspaceStack | null): boolean =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.tracked === right.tracked &&
    left.number === right.number &&
    stackKey(left) === stackKey(right) &&
    left.layers.every((layer, index) => {
      const other = right.layers[index]?.pullRequest ?? null;
      const mine = layer.pullRequest;
      return (
        mine?.number === other?.number &&
        mine?.state === other?.state &&
        mine?.isDraft === other?.isDraft
      );
    }));
