import { ChevronsUpDownIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../../components/ui/menu";
import type { Profile } from "./logic";
import { ProfileDialog } from "./ProfileDialog";
import { useProfiles } from "./store";
import { useSwitchProfile } from "./useProfileScope";

const ALL_PROJECTS = "All projects";

export function ProfileMenu() {
  const { state, active } = useProfiles();
  const switchProfile = useSwitchProfile();
  const [editing, setEditing] = useState<{ readonly profile: Profile | null } | null>(null);
  const label = active?.name ?? ALL_PROJECTS;
  return (
    <>
      <Menu>
        <MenuTrigger
          render={<Button size="xs" variant="ghost-muted" aria-label={`Profile: ${label}`} />}
        >
          <span className="truncate">{label}</span>
          <ChevronsUpDownIcon className="size-3 shrink-0" />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup value={active}>
            <MenuRadioItem value={null} closeOnClick onClick={() => switchProfile(null)}>
              {ALL_PROJECTS}
            </MenuRadioItem>
            {state.profiles.map((profile) => (
              <MenuRadioItem
                key={profile.name}
                value={profile}
                closeOnClick
                onClick={() => switchProfile(profile)}
              >
                {profile.name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          {active === null ? null : (
            <MenuItem onClick={() => setEditing({ profile: active })}>Edit {active.name}…</MenuItem>
          )}
          <MenuItem onClick={() => setEditing({ profile: null })}>New profile…</MenuItem>
        </MenuPopup>
      </Menu>
      {editing === null ? null : (
        <ProfileDialog
          profile={editing.profile}
          onCreated={switchProfile}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
