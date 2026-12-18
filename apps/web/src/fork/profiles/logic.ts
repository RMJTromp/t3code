import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ScopedProjectRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const Profile = Schema.Struct({
  name: Schema.String,
  projectKeys: Schema.Array(Schema.String),
});
export type Profile = typeof Profile.Type;

export const ProfilesState = Schema.Struct({
  /** Null shows every project. */
  active: Schema.NullOr(Schema.String),
  profiles: Schema.Array(Profile),
});
export type ProfilesState = typeof ProfilesState.Type;

export type ProfileProject = Pick<EnvironmentProject, "environmentId" | "id" | "isScratch">;

export const projectKeyOf = (project: ProfileProject) =>
  scopedProjectKey(scopeProjectRef(project.environmentId, project.id));

/** Chats without a project share one scratch project, which belongs to every profile. */
export function hiddenProjectKeys(
  profile: Profile | null,
  projects: ReadonlyArray<ProfileProject>,
  alwaysShown: ReadonlyArray<string | null> = [],
): ReadonlySet<string> {
  if (profile === null) return new Set();
  const shown = new Set([...profile.projectKeys, ...alwaysShown]);
  return new Set(
    projects
      .filter((project) => project.isScratch !== true)
      .map(projectKeyOf)
      .filter((key) => !shown.has(key)),
  );
}

/** Where a new chat starts: the profile's own projects, never the shared scratch project. */
export function startProjects<T extends ProfileProject>(
  profile: Profile | null,
  projects: ReadonlyArray<T>,
): ReadonlyArray<T> {
  if (profile === null) return projects;
  return projects.filter((project) => profile.projectKeys.includes(projectKeyOf(project)));
}

export function shownProjects<T extends ProfileProject>(
  projects: ReadonlyArray<T>,
  hidden: ReadonlySet<string>,
): ReadonlyArray<T> {
  if (hidden.size === 0) return projects;
  return projects.filter((project) => !hidden.has(projectKeyOf(project)));
}

export function shownThreads<T extends ScopedProjectRef>(
  threads: ReadonlyArray<T>,
  hidden: ReadonlySet<string>,
): ReadonlyArray<T> {
  if (hidden.size === 0) return threads;
  return threads.filter((thread) => !hidden.has(scopedProjectKey(thread)));
}

export function isProfileNameTaken(
  state: ProfilesState,
  name: string,
  previousName: string | null,
): boolean {
  return state.profiles.some(
    (profile) => profile.name !== previousName && profile.name.toLowerCase() === name.toLowerCase(),
  );
}

export function withProfile(
  state: ProfilesState,
  profile: Profile,
  previousName: string | null,
): ProfilesState {
  return {
    active: previousName !== null && state.active === previousName ? profile.name : state.active,
    profiles: state.profiles.some((entry) => entry.name === previousName)
      ? state.profiles.map((entry) => (entry.name === previousName ? profile : entry))
      : [...state.profiles, profile],
  };
}

export function withoutProfile(state: ProfilesState, name: string): ProfilesState {
  return {
    active: state.active === name ? null : state.active,
    profiles: state.profiles.filter((profile) => profile.name !== name),
  };
}

export function withProjectInActiveProfile(
  state: ProfilesState,
  projectKey: string,
): ProfilesState {
  return {
    ...state,
    profiles: state.profiles.map((profile) =>
      profile.name === state.active && !profile.projectKeys.includes(projectKey)
        ? { ...profile, projectKeys: [...profile.projectKeys, projectKey] }
        : profile,
    ),
  };
}
