import { LayersIcon } from "lucide-react";

import {
  type CommandPaletteActionItem,
  ITEM_ICON_CLASS,
} from "../../components/CommandPalette.logic";
import { useProfiles } from "./store";
import { useSwitchProfile } from "./useProfileScope";

export function useProfilePaletteItems(): ReadonlyArray<CommandPaletteActionItem> {
  const { state, active } = useProfiles();
  const switchProfile = useSwitchProfile();
  return (state.profiles.length === 0 ? [] : [null, ...state.profiles])
    .filter((profile) => profile?.name !== active?.name)
    .map((profile) => ({
      kind: "action",
      value: `action:switch-profile:${profile?.name ?? ""}`,
      searchTerms: ["switch profile", profile?.name ?? "all projects"],
      title: profile === null ? "Show all projects" : `Switch to ${profile.name}`,
      icon: <LayersIcon className={ITEM_ICON_CLASS} />,
      run: async () => switchProfile(profile),
    }));
}
