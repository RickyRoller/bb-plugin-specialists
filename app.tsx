// bb-plugin-specialists — the Specialists page: set up the agents you @mention.
//
// Compiled by `bb plugin build` into dist/app.js + dist/app.css. React and
// @get-bb/plugin-sdk/app are provided by the BB app at load time (never bundled).
import { useCallback, useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  definePluginApp,
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import type { rpcContract, Specialist, SpecialistGroup } from "./server";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** The specialist list, kept current by the server's change signal. */
function useSpecialists() {
  const rpc = useRpc<typeof rpcContract>();
  const [specialists, setSpecialists] = useState<Specialist[] | null>(null);
  const [groups, setGroups] = useState<SpecialistGroup[]>([]);
  const [error, setError] = useState<string | null>(null);
  const refetch = useCallback(() => {
    Promise.all([rpc.call("specialists_list"), rpc.call("groups_list")]).then(
      ([specialistsResult, groupsResult]) => {
        setSpecialists(specialistsResult.specialists);
        setGroups(groupsResult.groups);
        setError(null);
      },
      (cause: unknown) => setError(errorMessage(cause)),
    );
  }, [rpc]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime("specialists-changed", refetch);
  return { rpc, specialists, groups, error, setError, refetch };
}

type Machine = { id: string; name: string };
type Project = { id: string; name: string };

/** Enrolled machines, for the picker and the row labels. */
function useMachines(): Machine[] {
  const rpc = useRpc<typeof rpcContract>();
  const [machines, setMachines] = useState<Machine[]>([]);
  useEffect(() => {
    rpc.call("machines_list").then(
      (result) => setMachines(result.machines),
      () => {},
    );
  }, [rpc]);
  return machines;
}

/** BB projects, for the scope picker and section headings. */
function useProjects(): Project[] {
  const rpc = useRpc<typeof rpcContract>();
  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => {
    rpc.call("projects_list").then(
      (result) => setProjects(result.projects),
      () => {},
    );
  }, [rpc]);
  return projects;
}

function pickerValue(
  specialist: Specialist,
): ExperimentalProviderModelPickerValue | null {
  if (specialist.providerId === null || specialist.model === null) return null;
  return {
    providerId: specialist.providerId,
    model: specialist.model,
    reasoningLevel: specialist.reasoningLevel ?? "medium",
  };
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium">{label}</span>
      {children}
      {hint === undefined ? null : (
        <span className="block text-xs text-muted-foreground">{hint}</span>
      )}
    </label>
  );
}

/** `editing` is the group being changed, or null for a new one. */
function GroupDialog({
  editing,
  onClose,
}: {
  editing: SpecialistGroup | null;
  onClose: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [name, setName] = useState(editing?.name ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [basePrompt, setBasePrompt] = useState(editing?.basePrompt ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cleanName = name.trim();
  const canSave = cleanName !== "" && !pending;
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    setPending(true);
    try {
      await rpc.call("groups_save", {
        group: {
          ...(editing === null ? {} : { id: editing.id }),
          name: cleanName,
          description: description.trim(),
          basePrompt: basePrompt.trim(),
        },
        replaces: editing === null ? null : editing.id,
      });
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-xl">
        <form onSubmit={save} className="space-y-4">
          <DialogHeader>
            <DialogTitle>
              {editing === null ? "New group" : `Edit ${editing.name}`}
            </DialogTitle>
            <DialogDescription>
              Groups organize specialists into sections and share a base prompt
              that is prepended to every member on handoff.
            </DialogDescription>
          </DialogHeader>
          <Field label="Name" hint="Shown as the section heading (e.g. Critics).">
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Critics"
              maxLength={64}
              autoFocus={editing === null}
            />
          </Field>
          <Field
            label="Description"
            hint="Optional summary shown under the group heading."
          >
            <Input
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="Read-only domain critics sharing the review protocol"
              maxLength={300}
            />
          </Field>
          <Field
            label="Shared base prompt"
            hint="Prepended before each member specialist's own prompt on every handoff. Updates take effect immediately."
          >
            <textarea
              value={basePrompt}
              onChange={(event) => setBasePrompt(event.target.value)}
              placeholder="Shared rules and protocol inherited by all specialists in this group…"
              rows={9}
              className="flex w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </Field>
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave}>
              {editing === null ? "Create" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteGroupDialog({
  group,
  memberCount,
  onClose,
  onConfirm,
}: {
  group: SpecialistGroup;
  memberCount: number;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setPending(true);
    try {
      await onConfirm();
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Delete group "{group.name}"?</DialogTitle>
          <DialogDescription>
            {memberCount === 1
              ? "Its 1 specialist will not be deleted—it will be moved back to ungrouped."
              : `Its ${memberCount} specialists will not be deleted—they will be moved back to ungrouped.`}
          </DialogDescription>
        </DialogHeader>
        {error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            onClick={confirm}
          >
            Delete group
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** `editing` is the specialist being changed, or null for a new one. */
function SpecialistDialog({
  editing,
  groups,
  onClose,
}: {
  editing: Specialist | null;
  groups: SpecialistGroup[];
  onClose: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [name, setName] = useState(editing?.name ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [prompt, setPrompt] = useState(editing?.prompt ?? "");
  const [model, setModel] =
    useState<ExperimentalProviderModelPickerValue | null>(
      editing === null ? null : pickerValue(editing),
    );
  const [permissionMode, setPermissionMode] = useState<
    Specialist["permissionMode"]
  >(editing?.permissionMode ?? "full");
  const [hostId, setHostId] = useState<string | null>(
    editing?.hostId ?? null,
  );
  const [projectId, setProjectId] = useState<string | null>(
    editing?.projectId ?? null,
  );
  const [groupId, setGroupId] = useState<string | null>(
    editing?.groupId ?? null,
  );
  const machines = useMachines();
  const projects = useProjects();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectedGroup =
    groupId === null
      ? null
      : (groups.find((each) => each.id === groupId) ?? null);

  // The picker needs a concrete starting value; ask the server for the
  // default model whenever this specialist has none yet.
  const needsDefault = model === null;
  useEffect(() => {
    if (!needsDefault) return;
    let cancelled = false;
    rpc.call("default_model").then(
      (value) => {
        if (!cancelled && value !== null) setModel(value);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, needsDefault]);

  const cleanName = name.trim().replace(/^[@!]/u, "").toLowerCase();
  const canSave = cleanName !== "" && prompt.trim() !== "" && !pending;
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    setPending(true);
    try {
      const rawReasoningLevel = model?.reasoningLevel?.trim();
      const reasoningLevel =
        rawReasoningLevel !== undefined && rawReasoningLevel !== ""
          ? rawReasoningLevel
          : null;
      await rpc.call("specialists_save", {
        specialist: {
          name: cleanName,
          description: description.trim(),
          prompt: prompt.trim(),
          providerId: model?.providerId ?? null,
          model: model?.model ?? null,
          reasoningLevel,
          permissionMode,
          hostId,
          projectId,
          groupId,
        },
        replaces:
          editing === null
            ? null
            : { name: editing.name, projectId: editing.projectId },
      });
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="sm:max-w-xl">
        <form onSubmit={save} className="space-y-4">
          <DialogHeader>
            <DialogTitle>
              {editing === null ? "New specialist" : `Edit @${editing.name}`}
            </DialogTitle>
            <DialogDescription>
              Mention it in any composer to hand that work off to a new thread.
            </DialogDescription>
          </DialogHeader>
          <Field
            label="Name"
            hint="What you type after @. Lowercase letters, digits, and dashes."
          >
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="reviewer"
              maxLength={32}
              autoFocus={editing === null}
            />
          </Field>
          <Field
            label="Description"
            hint="Shown in the mention menu, and tells other agents when to use it."
          >
            <Input
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="Reviews code changes for bugs and risky design"
              maxLength={300}
            />
          </Field>
          <Field
            label="Prompt"
            hint={
              selectedGroup !== null && selectedGroup.basePrompt.trim() !== ""
                ? `Standing instructions. The "${selectedGroup.name}" group's shared base prompt is prepended automatically; the task is added after this.`
                : "Standing instructions. The task it is handed is added after this."
            }
          >
            <textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="You are a meticulous code reviewer. Report correctness bugs first…"
              rows={9}
              className="flex w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
          </Field>
          <Field
            label="Group"
            hint="Optional group for organizing specialists and sharing a base prompt across global or project-scoped members."
          >
            <select
              value={groupId ?? ""}
              onChange={(event) =>
                setGroupId(
                  event.target.value === "" ? null : event.target.value,
                )
              }
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="">None (ungrouped)</option>
              {groups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
              {groupId !== null &&
              !groups.some((group) => group.id === groupId) ? (
                <option value={groupId}>{groupId} (missing)</option>
              ) : null}
            </select>
          </Field>
          <div className="space-y-1.5">
            <span className="block text-sm font-medium">Model</span>
            {model === null ? (
              <p className="text-sm text-muted-foreground">
                Uses the project's default model.
              </p>
            ) : (
              <ProviderModelPicker value={model} onChange={setModel} />
            )}
          </div>
          <div className="space-y-1.5">
            <span className="block text-sm font-medium">Permissions</span>
            {model === null ? (
              <p className="text-sm text-muted-foreground">
                {permissionMode === "full" ? "Full access" : permissionMode}
              </p>
            ) : (
              <PermissionModePicker
                providerId={model.providerId}
                value={permissionMode}
                onChange={setPermissionMode}
                align="start"
              />
            )}
            <span className="block text-xs text-muted-foreground">
              What the specialist's thread may do without asking.
            </span>
          </div>
          <Field
            label="Project"
            hint="Global specialists are available everywhere. Project-scoped specialists only appear in that project."
          >
            <select
              value={projectId ?? ""}
              onChange={(event) =>
                setProjectId(
                  event.target.value === "" ? null : event.target.value,
                )
              }
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="">Global (all projects)</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
              {projectId !== null &&
              projects.length > 0 &&
              !projects.some((project) => project.id === projectId) ? (
                <option value={projectId}>{projectId} (missing)</option>
              ) : null}
            </select>
          </Field>
          <Field
            label="Machine"
            hint="Where the specialist's thread runs. On another machine than the requester's, it gets a fresh workspace there."
          >
            <select
              value={hostId ?? ""}
              onChange={(event) =>
                setHostId(event.target.value === "" ? null : event.target.value)
              }
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="">Requester's machine</option>
              {machines.map((machine) => (
                <option key={machine.id} value={machine.id}>
                  {machine.name}
                </option>
              ))}
              {hostId !== null &&
              machines.length > 0 &&
              !machines.some((machine) => machine.id === hostId) ? (
                <option value={hostId}>{hostId} (missing)</option>
              ) : null}
            </select>
          </Field>
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave}>
              {editing === null ? "Create" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SpecialistRow({
  specialist,
  machineName,
  scopeLabel,
  onEdit,
  onRemove,
}: {
  specialist: Specialist;
  machineName: string | null;
  scopeLabel?: string | null;
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <li className="flex items-start gap-3 py-3 text-sm">
      <Icon name="Bot" className="mt-0.5 size-4 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium">@{specialist.name}</span>
          {scopeLabel === undefined || scopeLabel === null ? null : (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
              {scopeLabel}
            </span>
          )}
          <span className="font-mono text-xs text-muted-foreground">
            {specialist.model ?? "project default model"}
          </span>
          {machineName === null ? null : (
            <span className="text-xs text-muted-foreground">
              on {machineName}
            </span>
          )}
        </div>
        {specialist.description === "" ? null : (
          <p className="mt-0.5 text-muted-foreground">
            {specialist.description}
          </p>
        )}
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="size-7 text-muted-foreground hover:text-foreground"
        aria-label={`Edit ${specialist.name}`}
        onClick={onEdit}
      >
        <Icon name="Edit" className="size-4" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="size-7 text-muted-foreground hover:text-foreground"
        aria-label={`Remove ${specialist.name}`}
        onClick={onRemove}
      >
        <Icon name="Trash2" className="size-4" />
      </Button>
    </li>
  );
}

function SpecialistsPage() {
  const { rpc, specialists, groups, error, setError } = useSpecialists();
  const machines = useMachines();
  const projects = useProjects();
  // undefined: dialog closed. null: creating. Otherwise: editing that one.
  const [dialog, setDialog] = useState<Specialist | null | undefined>(
    undefined,
  );
  const [groupDialog, setGroupDialog] = useState<
    SpecialistGroup | null | undefined
  >(undefined);
  const [deletingGroup, setDeletingGroup] = useState<{
    group: SpecialistGroup;
    memberCount: number;
  } | null>(null);
  const projectName = (id: string) =>
    projects.find((each) => each.id === id)?.name ?? id;

  const knownGroupIds = new Set(groups.map((each) => each.id));
  const membersByGroup = new Map<string, Specialist[]>();
  const ungroupedSpecialists: Specialist[] = [];
  if (specialists !== null) {
    for (const specialist of specialists) {
      if (specialist.groupId !== null && knownGroupIds.has(specialist.groupId)) {
        const bucket = membersByGroup.get(specialist.groupId) ?? [];
        bucket.push(specialist);
        membersByGroup.set(specialist.groupId, bucket);
      } else {
        ungroupedSpecialists.push(specialist);
      }
    }
  }

  const ungroupedSections: Array<{
    key: string;
    label: string | null;
    items: Specialist[];
  }> = [];
  if (ungroupedSpecialists.length > 0) {
    const globalItems = ungroupedSpecialists.filter(
      (each) => each.projectId === null,
    );
    const byProject = new Map<string, Specialist[]>();
    for (const specialist of ungroupedSpecialists) {
      if (specialist.projectId === null) continue;
      const bucket = byProject.get(specialist.projectId) ?? [];
      bucket.push(specialist);
      byProject.set(specialist.projectId, bucket);
    }
    const hasScoped = byProject.size > 0;
    const hasGroups = groups.length > 0;
    if (globalItems.length > 0) {
      ungroupedSections.push({
        key: "global",
        label: hasScoped ? "Global" : hasGroups ? "Ungrouped" : null,
        items: globalItems,
      });
    }
    const sortedProjects = [...byProject.entries()].sort(([a], [b]) =>
      projectName(a).localeCompare(projectName(b)),
    );
    for (const [projectId, items] of sortedProjects) {
      ungroupedSections.push({
        key: projectId,
        label: projectName(projectId),
        items,
      });
    }
  }

  const renderRow = (specialist: Specialist, showScopeBadge: boolean) => (
    <SpecialistRow
      key={`${specialist.projectId ?? "global"}:${specialist.name}`}
      specialist={specialist}
      scopeLabel={
        showScopeBadge
          ? specialist.projectId === null
            ? "Global"
            : projectName(specialist.projectId)
          : null
      }
      machineName={
        specialist.hostId === null
          ? null
          : (machines.find((each) => each.id === specialist.hostId)?.name ??
            specialist.hostId)
      }
      onEdit={() => setDialog(specialist)}
      onRemove={() => {
        rpc
          .call("specialists_remove", {
            name: specialist.name,
            projectId: specialist.projectId,
          })
          .catch((cause: unknown) => setError(errorMessage(cause)));
      }}
    />
  );

  const handleDeleteGroup = (group: SpecialistGroup, memberCount: number) => {
    if (memberCount > 0) {
      setDeletingGroup({ group, memberCount });
      return;
    }
    rpc
      .call("groups_remove", { id: group.id })
      .catch((cause: unknown) => setError(errorMessage(cause)));
  };

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <div className="flex items-start justify-between gap-4">
          <p className="text-sm text-muted-foreground">
            Mention a specialist in a message, like{" "}
            <code>ask the @reviewer to look over the unstaged changes</code>,
            and the thread hands that work to a new thread running the
            specialist's prompt and model.
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="outline" onClick={() => setGroupDialog(null)}>
              <Icon name="Plus" className="size-4" />
              New group
            </Button>
            <Button onClick={() => setDialog(null)}>
              <Icon name="Plus" className="size-4" />
              New
            </Button>
          </div>
        </div>
        {error === null ? null : (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="mt-4 space-y-5">
          {specialists === null ? (
            <div
              role="status"
              className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
            >
              Loading specialists…
            </div>
          ) : specialists.length === 0 && groups.length === 0 ? (
            <div
              role="status"
              className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
            >
              No specialists yet. Create one to @mention it.
            </div>
          ) : (
            <>
              {groups.map((group) => {
                const members = membersByGroup.get(group.id) ?? [];
                const hasMixedOrScoped = members.some(
                  (each) => each.projectId !== null,
                );
                return (
                  <section key={`group:${group.id}`} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 px-1">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                            {group.name}
                          </h2>
                          {group.basePrompt.trim() === "" ? null : (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                              Shared prompt
                            </span>
                          )}
                        </div>
                        {group.description === "" ? null : (
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {group.description}
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-foreground"
                          aria-label={`Edit group ${group.name}`}
                          onClick={() => setGroupDialog(group)}
                        >
                          <Icon name="Edit" className="size-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-foreground"
                          aria-label={`Delete group ${group.name}`}
                          onClick={() =>
                            handleDeleteGroup(group, members.length)
                          }
                        >
                          <Icon name="Trash2" className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                    {members.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-border px-4 py-3 text-xs text-muted-foreground">
                        No specialists in this group yet. Edit a specialist to
                        assign it here.
                      </div>
                    ) : (
                      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card px-4">
                        {members.map((specialist) =>
                          renderRow(specialist, hasMixedOrScoped),
                        )}
                      </ul>
                    )}
                  </section>
                );
              })}
              {ungroupedSections.map((section) => (
                <section key={section.key} className="space-y-1.5">
                  {section.label === null ? null : (
                    <h2 className="px-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      {section.label}
                    </h2>
                  )}
                  <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card px-4">
                    {section.items.map((specialist) =>
                      renderRow(specialist, false),
                    )}
                  </ul>
                </section>
              ))}
            </>
          )}
        </div>
      </div>
      {dialog === undefined ? null : (
        <SpecialistDialog
          key={`${dialog?.projectId ?? "global"}:${dialog?.name ?? ""}`}
          editing={dialog}
          groups={groups}
          onClose={() => setDialog(undefined)}
        />
      )}
      {groupDialog === undefined ? null : (
        <GroupDialog
          key={groupDialog?.id ?? "__new__"}
          editing={groupDialog}
          onClose={() => setGroupDialog(undefined)}
        />
      )}
      {deletingGroup === null ? null : (
        <DeleteGroupDialog
          group={deletingGroup.group}
          memberCount={deletingGroup.memberCount}
          onClose={() => setDeletingGroup(null)}
          onConfirm={async () => {
            await rpc.call("groups_remove", { id: deletingGroup.group.id });
          }}
        />
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "specialists",
    title: "Specialists",
    icon: "Bot",
    path: "specialists",
    component: SpecialistsPage,
  });
});
