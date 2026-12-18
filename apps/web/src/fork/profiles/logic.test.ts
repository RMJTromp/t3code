import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hiddenProjectKeys,
  type ProfilesState,
  startProjects,
  withoutProfile,
  withProfile,
  withProjectInActiveProfile,
} from "./logic";

const project = (id: string) => ({
  environmentId: EnvironmentId.make("mac"),
  id: ProjectId.make(id),
});
const projects = [
  project("api"),
  project("thesis"),
  { ...project("scratch"), isScratch: true as const },
];
const work = { name: "Work", projectKeys: ["mac:api"] };
const school = { name: "School", projectKeys: ["mac:thesis"] };
const inWork: ProfilesState = { active: "Work", profiles: [work, school] };

describe("profiles", () => {
  it("hides other profiles' projects, but never projectless chats or the open project", () => {
    expect(hiddenProjectKeys(null, projects)).toEqual(new Set());
    expect(hiddenProjectKeys(work, projects)).toEqual(new Set(["mac:thesis"]));
    expect(hiddenProjectKeys(work, projects, ["mac:thesis"])).toEqual(new Set());
  });

  it("starts new chats in the profile's own projects, not the scratch project", () => {
    expect(startProjects(null, projects)).toEqual(projects);
    expect(startProjects(work, projects)).toEqual([project("api")]);
  });

  it("keeps the active profile active through a rename and falls back to all on delete", () => {
    const renamed = withProfile(inWork, { ...work, name: "Job" }, "Work");
    expect(renamed).toEqual({ active: "Job", profiles: [{ ...work, name: "Job" }, school] });
    expect(withProfile(inWork, { ...school, name: "Uni" }, "School").active).toBe("Work");
    expect(withoutProfile(inWork, "Work")).toEqual({ active: null, profiles: [school] });
    expect(withoutProfile(inWork, "School").active).toBe("Work");
  });

  it("puts an added project in the active profile only", () => {
    const added = withProjectInActiveProfile(inWork, "mac:new");
    expect(added.profiles).toEqual([{ ...work, projectKeys: ["mac:api", "mac:new"] }, school]);
    expect(withProjectInActiveProfile(added, "mac:new")).toEqual(added);
    expect(withProjectInActiveProfile({ ...inWork, active: null }, "mac:new").profiles).toEqual(
      inWork.profiles,
    );
  });
});
