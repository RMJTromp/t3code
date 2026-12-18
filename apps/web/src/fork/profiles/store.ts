import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts";

import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  useLocalStorage,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import { readProjects } from "../../state/entities";
import { forkWorkspaceSidebarEnabled } from "../workspaces/registry";
import {
  hiddenProjectKeys,
  type Profile,
  type ProfileProject,
  ProfilesState,
  projectKeyOf,
  shownProjects,
  shownThreads,
  withProjectInActiveProfile,
} from "./logic";

const STORAGE_KEY = "t3fork:profiles:v1";
const NO_PROFILES: ProfilesState = { active: null, profiles: [] };

/** Upstream's sidebar has no profile menu, so falling back to it must not leave projects hidden. */
const usableState = (state: ProfilesState) => (forkWorkspaceSidebarEnabled() ? state : NO_PROFILES);

const activeProfileOf = (state: ProfilesState): Profile | null =>
  state.profiles.find((profile) => profile.name === state.active) ?? null;

export function useProfiles() {
  const [stored] = useLocalStorage(STORAGE_KEY, NO_PROFILES, ProfilesState);
  const state = usableState(stored);
  return { state, active: activeProfileOf(state) };
}

export function updateProfiles(change: (state: ProfilesState) => ProfilesState): void {
  writeLocalStorageValue(STORAGE_KEY, change, NO_PROFILES, ProfilesState);
}

export function subscribeProfiles(onChange: () => void): () => void {
  return subscribeLocalStorageKey(STORAGE_KEY, onChange);
}

const readActiveProfile = () =>
  activeProfileOf(usableState(readLocalStorageValue(STORAGE_KEY, NO_PROFILES, ProfilesState)));

export function isHiddenByProfile(ref: ScopedProjectRef): boolean {
  return hiddenProjectKeys(readActiveProfile(), readProjects()).has(scopedProjectKey(ref));
}

export function readProfileProjects<T extends ProfileProject>(
  projects: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return shownProjects(projects, hiddenProjectKeys(readActiveProfile(), projects));
}

export function readProfileThreads<T extends ScopedProjectRef>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return shownThreads(threads, hiddenProjectKeys(readActiveProfile(), readProjects()));
}

/** Null while every project shows. */
export function readProfileProjectKeys(
  projects: ReadonlyArray<ProfileProject>,
): ReadonlySet<string> | null {
  const active = readActiveProfile();
  if (active === null) return null;
  return new Set(shownProjects(projects, hiddenProjectKeys(active, projects)).map(projectKeyOf));
}

/** A project added while a profile is active joins it, or it would vanish on the next switch. */
export function addProjectToActiveProfile(ref: ScopedProjectRef): void {
  if (readActiveProfile() === null) return;
  updateProfiles((state) => withProjectInActiveProfile(state, scopedProjectKey(ref)));
}
