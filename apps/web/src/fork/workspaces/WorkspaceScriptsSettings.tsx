import type { EnvironmentId, ProjectId, ProjectWorkspaceScripts } from "@t3tools/contracts";
import { PlayIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { SettingsSection } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { randomUUID } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { BashEditor } from "./BashEditor";
import { forkWorkspaceEnvironment, useProjectWorkspaceScriptsState } from "./state";

const AUTOSAVE_DELAY_MS = 600;

type ScriptsDraft = Omit<ProjectWorkspaceScripts, "projectId">;

/** One project's workspace target branch, setup, archive, and extra scripts. */
export function WorkspaceScriptsSettings({
  projects,
}: {
  projects: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>;
}) {
  const primary = projects[0];
  const { loaded, scripts } = useProjectWorkspaceScriptsState(
    primary?.environmentId ?? null,
    primary?.id ?? null,
  );
  if (primary === undefined || !loaded) return null;
  return (
    <WorkspaceScriptsEditor
      key={`${primary.environmentId}:${primary.id}`}
      saved={scripts}
      projects={projects}
    />
  );
}

function WorkspaceScriptsEditor({
  saved,
  projects,
}: {
  saved: ScriptsDraft;
  projects: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>;
}) {
  const command = useAtomCommand(forkWorkspaceEnvironment.command);
  // Null while nothing is unsaved, so updates from other devices show through.
  const [draft, setDraft] = useState<ScriptsDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const saveState = useRef<{
    draft: ScriptsDraft | null;
    timer: number | null;
    queued: ScriptsDraft | null;
    inFlight: boolean;
  }>({ draft: null, timer: null, queued: null, inFlight: false });
  const shown: ScriptsDraft = draft ?? saved;

  const drainSave = async () => {
    const state = saveState.current;
    if (state.inFlight) return;
    state.inFlight = true;
    setSaving(true);
    let failed: ScriptsDraft | null = null;
    try {
      while (state.queued !== null) {
        const value = state.queued;
        state.queued = null;
        failed = value;
        const results = await Promise.all(
          projects.map((project) =>
            command({
              environmentId: project.environmentId,
              input: { type: "setProjectScripts", scripts: { ...value, projectId: project.id } },
            }),
          ),
        );
        if (results.every((result) => result._tag === "Success")) failed = null;
      }
    } finally {
      state.inFlight = false;
      setSaving(false);
      if (failed !== null) {
        // Keep the unsaved value so blur or leaving retries instead of dropping it.
        state.queued = failed;
      } else if (state.timer === null && state.queued === null) {
        state.draft = null;
        setDraft(null);
      }
    }
  };

  const flush = () => {
    const state = saveState.current;
    if (state.timer !== null) {
      window.clearTimeout(state.timer);
      state.timer = null;
      if (state.draft !== null) state.queued = state.draft;
    }
    if (state.queued !== null) void drainSave();
  };

  const edit = (change: (current: ScriptsDraft) => ScriptsDraft) => {
    const state = saveState.current;
    const next = change(state.draft ?? saved);
    state.draft = next;
    setDraft(next);
    if (state.timer !== null) window.clearTimeout(state.timer);
    state.timer = window.setTimeout(flush, AUTOSAVE_DELAY_MS);
  };

  const flushOnLeave = useEffectEvent(flush);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Leaving the page calls no handler, so only unmount can save the last keystrokes.
  useEffect(() => () => flushOnLeave(), []);

  return (
    <SettingsSection
      id="workspace-scripts"
      title="Workspaces"
      titleAction={
        saving ? <span className="text-muted-foreground/60 text-xs">Saving…</span> : null
      }
    >
      <div className="flex flex-col gap-5 px-3 py-3 sm:px-4">
        <ScriptField label="Default target branch">
          <Input
            aria-label="Default target branch"
            placeholder="Repository default"
            value={shown.targetBranch}
            onChange={(event) => {
              const targetBranch = event.target.value;
              edit((current) => ({ ...current, targetBranch }));
            }}
            onBlur={flush}
          />
        </ScriptField>
        <ScriptField label="Setup script">
          <BashEditor
            label="Setup script"
            value={shown.setup}
            minRows={8}
            onChange={(setup) => edit((current) => ({ ...current, setup }))}
            onBlur={flush}
          />
        </ScriptField>
        <ScriptField label="Archive script">
          <BashEditor
            label="Archive script"
            value={shown.archive}
            minRows={6}
            onChange={(archive) => edit((current) => ({ ...current, archive }))}
            onBlur={flush}
          />
        </ScriptField>
        <ScriptField label="Scripts">
          <div className="flex flex-col gap-3">
            {shown.scripts.map((script) => (
              <div
                key={script.id}
                className="flex flex-col gap-2 rounded-lg border border-border p-2.5"
              >
                <div className="flex items-center gap-2">
                  <PlayIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <Input
                    aria-label="Script name"
                    placeholder="Name"
                    value={script.name}
                    onChange={(event) => {
                      const name = event.target.value;
                      edit((current) => ({
                        ...current,
                        scripts: current.scripts.map((entry) =>
                          entry.id === script.id ? { ...entry, name } : entry,
                        ),
                      }));
                    }}
                    onBlur={flush}
                  />
                  <Button
                    size="icon-sm"
                    variant="ghost-destructive"
                    aria-label={`Remove ${script.name || "script"}`}
                    onClick={() =>
                      edit((current) => ({
                        ...current,
                        scripts: current.scripts.filter((entry) => entry.id !== script.id),
                      }))
                    }
                  >
                    <Trash2Icon />
                  </Button>
                </div>
                <BashEditor
                  label={`${script.name || "Script"} command`}
                  value={script.command}
                  minRows={3}
                  onChange={(commandText) =>
                    edit((current) => ({
                      ...current,
                      scripts: current.scripts.map((entry) =>
                        entry.id === script.id ? { ...entry, command: commandText } : entry,
                      ),
                    }))
                  }
                  onBlur={flush}
                />
              </div>
            ))}
            <div>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  edit((current) => ({
                    ...current,
                    scripts: [
                      ...current.scripts,
                      { id: randomUUID().slice(0, 8), name: "", command: "" },
                    ],
                  }))
                }
              >
                <PlusIcon />
                Add script
              </Button>
            </div>
          </div>
        </ScriptField>
      </div>
    </SettingsSection>
  );
}

function ScriptField(props: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="font-medium text-sm">{props.label}</h3>
      {props.children}
    </div>
  );
}
