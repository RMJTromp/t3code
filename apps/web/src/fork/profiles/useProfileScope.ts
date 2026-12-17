import { scopedProjectKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import {
  readProjects,
  readThreadShells,
  useProjects,
  useThreadWorkspace,
} from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { isUserChat } from "../workspaces/logic";
import { forkHiddenThreadIds } from "../workspaces/registry";
import {
  hiddenProjectKeys,
  type Profile,
  type ProfileProject,
  shownProjects,
  shownThreads,
  startProjects,
} from "./logic";
import { updateProfiles, useProfiles } from "./store";

/** The project behind the open chat, draft, or inbox; it stays listed outside its profile. */
function useOpenProjectKey(): string | null {
  const target = useThreadRouteTarget();
  const threadRef = target?.kind === "server" ? target.threadRef : null;
  const thread = useThreadWorkspace(threadRef);
  const draftKey = useComposerDraftStore((state) => {
    const draft = target?.kind === "draft" ? state.getDraftSession(target.draftId) : null;
    return draft === null ? null : scopedProjectKey(draft);
  });
  const inbox = useSearch({ from: "/_chat/inbox", shouldThrow: false });
  if (threadRef !== null && thread !== null) {
    return scopedProjectKey({
      environmentId: threadRef.environmentId,
      projectId: thread.projectId,
    });
  }
  if (inbox?.environmentId !== undefined && inbox.projectId !== undefined) {
    return scopedProjectKey({ environmentId: inbox.environmentId, projectId: inbox.projectId });
  }
  return draftKey;
}

export function useProfileProjects<T extends ProfileProject>(
  projects: ReadonlyArray<T>,
  alsoShown: string | null = null,
): ReadonlyArray<T> {
  const { active } = useProfiles();
  const hidden = hiddenProjectKeys(active, projects, [useOpenProjectKey(), alsoShown]);
  return shownProjects(projects, hidden);
}

export function useProfileStartProjects<T extends ProfileProject>(
  projects: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return startProjects(useProfiles().active, projects);
}

export function useProfileThreads<T extends ScopedProjectRef>(
  threads: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const { active } = useProfiles();
  return shownThreads(threads, hiddenProjectKeys(active, useProjects(), [useOpenProjectKey()]));
}

/** Leaves a project the profile hides for the chat last visited in the profile. */
export function useSwitchProfile() {
  const navigate = useNavigate();
  const openProjectKey = useOpenProjectKey();
  return (profile: Profile | null) => {
    updateProfiles((state) => ({ ...state, active: profile?.name ?? null }));
    if (profile === null || openProjectKey === null) return;
    if (!hiddenProjectKeys(profile, readProjects()).has(openProjectKey)) return;
    const [latest] = readThreadShells()
      .filter(
        (thread) =>
          thread.archivedAt === null &&
          isUserChat(thread) &&
          profile.projectKeys.includes(scopedProjectKey(thread)) &&
          !forkHiddenThreadIds(thread.environmentId).has(thread.id),
      )
      .toSorted((left, right) =>
        (right.lastVisitedAt ?? right.updatedAt).localeCompare(
          left.lastVisitedAt ?? left.updatedAt,
        ),
      );
    void (latest === undefined
      ? navigate({ to: "/" })
      : navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(latest.environmentId, latest.id)),
        }));
  };
}
