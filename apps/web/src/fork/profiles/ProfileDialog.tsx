import { useState } from "react";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { useProjects } from "../../state/entities";
import {
  isProfileNameTaken,
  type Profile,
  projectKeyOf,
  withoutProfile,
  withProfile,
} from "./logic";
import { updateProfiles, useProfiles } from "./store";

export function ProfileDialog({
  profile,
  onCreated,
  onClose,
}: {
  profile: Profile | null;
  onCreated: (profile: Profile) => void;
  onClose: () => void;
}) {
  const projects = useProjects().filter(
    (project) => project.isScratch !== true && project.archivedAt == null,
  );
  const { state } = useProfiles();
  const [name, setName] = useState(profile?.name ?? "");
  const [projectKeys, setProjectKeys] = useState<ReadonlyArray<string>>(profile?.projectKeys ?? []);
  const previousName = profile?.name ?? null;
  const trimmed = name.trim();
  const taken = isProfileNameTaken(state, trimmed, previousName);

  const hasProject = projects.some((project) => projectKeys.includes(projectKeyOf(project)));

  const save = () => {
    const saved = { name: trimmed, projectKeys };
    updateProfiles((current) => withProfile(current, saved, previousName));
    if (profile === null) onCreated(saved);
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="max-w-sm">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{profile === null ? "New profile" : "Edit profile"}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <Input
                autoFocus
                aria-label="Name"
                placeholder="Name"
                value={name}
                aria-invalid={taken}
                onChange={(event) => setName(event.target.value)}
              />
              {taken ? (
                <p role="alert" className="text-destructive text-xs">
                  This name is already used.
                </p>
              ) : null}
              <ul aria-label="Projects" className="flex flex-col gap-3">
                {projects.map((project) => {
                  const key = projectKeyOf(project);
                  return (
                    <li key={key}>
                      <Label className="w-full cursor-pointer">
                        <Checkbox
                          checked={projectKeys.includes(key)}
                          onCheckedChange={(checked) =>
                            setProjectKeys((current) =>
                              checked
                                ? [...current, key]
                                : current.filter((entry) => entry !== key),
                            )
                          }
                        />
                        <ProjectFavicon project={project} className="size-4 shrink-0" />
                        <span className="truncate">{project.title}</span>
                      </Label>
                    </li>
                  );
                })}
              </ul>
            </div>
          </DialogPanel>
          <DialogFooter>
            {profile === null ? null : (
              <Button
                type="button"
                variant="ghost-destructive"
                className="mr-auto"
                onClick={() => {
                  updateProfiles((current) => withoutProfile(current, profile.name));
                  onClose();
                }}
              >
                Delete
              </Button>
            )}
            <Button type="submit" disabled={trimmed === "" || taken || !hasProject}>
              {profile === null ? "Create" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
