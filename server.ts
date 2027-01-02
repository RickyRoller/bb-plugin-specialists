// bb-plugin-specialists — specialist agents you can @mention.
//
// A specialist is a named agent preset: description, prompt, and model. One
// store in bb.storage.kv serves every surface: the Specialists page (app.tsx,
// over RPC), the `@` mention provider, the `specialist_handoff` agent tool,
// and the `bb specialists` CLI.
//
// Mentioning a specialist attaches agent-only context telling the mentioning
// thread to hand the work off. The handoff spawns a child thread on the
// specialist's model, in the mentioning thread's workspace, so the specialist
// sees the same files and uncommitted changes. A specialist pinned to another
// machine (or a handoff sent to one) gets a fresh workspace on that machine.
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";

const PERMISSION_MODES = ["full", "auto", "accept-edits"] as const;

/**
 * Reasoning level id advertised by the model (e.g. low, medium, high, xhigh,
 * max, or provider-specific levels such as ultra or persistent).
 */
const reasoningLevelSchema = z.string().trim().min(1).max(64);

/** Lowercase so `@reviewer` reads naturally and doubles as the stable id. */
const nameSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,31}$/u,
    "Name must be 1-32 lowercase letters, digits, or dashes",
  );

/** Lowercase slug id for a specialist group (e.g. "critics"). */
const groupIdSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,31}$/u,
    "Group id must be 1-32 lowercase letters, digits, or dashes",
  );

const specialistGroupSchema = z.object({
  id: groupIdSchema,
  name: z.string().trim().min(1, "Group name is required").max(64),
  description: z.string().trim().max(300).default(""),
  basePrompt: z.string().trim().max(50_000).default(""),
});
export type SpecialistGroup = z.infer<typeof specialistGroupSchema>;

const specialistGroupInputSchema = z.object({
  id: groupIdSchema.optional(),
  name: z.string().trim().min(1, "Group name is required").max(64),
  description: z.string().trim().max(300).default(""),
  basePrompt: z.string().trim().max(50_000).default(""),
});

const specialistSchema = z.object({
  name: nameSchema,
  description: z.string().trim().max(300),
  prompt: z.string().trim().min(1, "Prompt is required").max(50_000),
  // null means "whatever the project would use for a new thread".
  providerId: z.string().min(1).nullable(),
  model: z.string().min(1).nullable(),
  reasoningLevel: reasoningLevelSchema.nullable(),
  // What the specialist's thread may do without asking. Rows saved before
  // this setting existed parse as full access.
  permissionMode: z.enum(PERMISSION_MODES).default("full"),
  // The machine (host id) it runs on. null follows the requester's machine.
  hostId: z.string().min(1).nullable().default(null),
  // The project this specialist is scoped to. null means global (all projects).
  projectId: z.string().min(1).nullable().default(null),
  // Optional specialist group id; inherits the group's shared basePrompt.
  groupId: groupIdSchema.nullable().default(null),
});
export type Specialist = z.infer<typeof specialistSchema>;

/** Per-handoff model change; omitted fields keep the specialist's own. */
const modelOverrideSchema = z.object({
  providerId: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  reasoningLevel: reasoningLevelSchema.optional(),
});
type ModelOverride = z.infer<typeof modelOverrideSchema>;

/** The execution settings a handoff runs with, after any override. */
function resolveExecution(
  specialist: Specialist,
  override: ModelOverride,
): Pick<Specialist, "providerId" | "model" | "reasoningLevel"> {
  const providerId = override.providerId ?? specialist.providerId;
  // A saved model belongs to the saved provider. Switching provider without
  // naming a model falls back to that provider's default.
  const providerChanged =
    override.providerId !== undefined &&
    override.providerId !== specialist.providerId;
  const model = override.model ?? (providerChanged ? null : specialist.model);
  return {
    providerId,
    model,
    reasoningLevel: override.reasoningLevel ?? specialist.reasoningLevel,
  };
}

const modelSelectionSchema = z.object({
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: reasoningLevelSchema,
});

const followUpModeSchema = z.enum(["steer", "queue"]);
type FollowUpMode = z.infer<typeof followUpModeSchema>;

const followUpDeliverySchema = z.enum(["started", "steered", "queued"]);
type FollowUpDelivery = z.infer<typeof followUpDeliverySchema>;

const handoffInputSchema = z.object({
  specialist: z.string(),
  task: z.string().trim().min(1).max(100_000),
  projectId: z.string(),
  // The workspace to share; null runs in the project's default.
  environmentId: z.string().nullable(),
  // Who is asking, as the specialist should read it, e.g. "The sage X".
  requestedBy: z.string().trim().min(1).max(200),
  // Optional plugin-owned parent and recovery identity (e.g. an Envoy PR).
  parentThreadId: z.string().optional(),
  handoffKey: z.string().min(1).max(200).optional(),
  // Optional: run this one handoff on a different model.
  override: modelOverrideSchema.optional(),
  // Optional: run this one handoff on this machine (id or name).
  machine: z.string().trim().min(1).optional(),
  // Optional: send the task as a follow-up to this earlier handoff thread.
  thread: z.string().trim().min(1).optional(),
  // Optional (with `thread`): "steer" injects into an active turn when supported;
  // "queue" (default) waits behind an active turn.
  mode: followUpModeSchema.optional(),
});
const keyedHandoffResultSchema = z.object({
  status: z.enum(["started", "failed", "uncertain"]),
  threadId: z.string().nullable(),
  error: z.string().nullable(),
});
type KeyedHandoffResult = z.infer<typeof keyedHandoffResultSchema>;

const specialistRefSchema = z.object({
  name: z.string(),
  projectId: z.string().nullable(),
});
type SpecialistRef = z.infer<typeof specialistRefSchema>;

export const rpcContract = defineRpcContract({
  specialists_list: {
    input: z.null(),
    output: z.object({ specialists: z.array(specialistSchema) }),
  },
  specialists_save: {
    // `replaces` identifies the existing specialist being edited (name + scope),
    // or a plain name string for backwards compatibility.
    input: z.object({
      specialist: specialistSchema,
      replaces: z.union([z.string(), specialistRefSchema]).nullable(),
    }),
    output: specialistSchema,
  },
  specialists_remove: {
    input: z.object({
      name: z.string(),
      projectId: z.string().nullable().optional(),
    }),
    output: z.object({ removed: z.boolean() }),
  },
  groups_list: {
    input: z.null(),
    output: z.object({ groups: z.array(specialistGroupSchema) }),
  },
  groups_save: {
    input: z.object({
      group: specialistGroupInputSchema,
      replaces: z.string().nullable(),
    }),
    output: specialistGroupSchema,
  },
  groups_remove: {
    input: z.object({ id: z.string() }),
    output: z.object({
      removed: z.boolean(),
      ungroupedCount: z.number().int().nonnegative(),
    }),
  },
  // For other plugins: hands work to a specialist in a thread with no
  // parent. The caller tracks the returned thread and reads its result.
  specialists_handoff: {
    input: handoffInputSchema,
    output: z.object({
      threadId: z.string(),
      delivery: followUpDeliverySchema.optional(),
    }),
  },
  // Versioned, idempotent handoff used by Envoy readiness monitors.
  specialists_handoff_capabilities: {
    input: z.null(),
    output: z.object({ keyedHandoffVersion: z.literal(1) }),
  },
  specialists_handoff_keyed: {
    input: handoffInputSchema.omit({ thread: true, mode: true }).extend({
      handoffKey: z.string().min(1).max(200),
      parentThreadId: z.string(),
      // Explicit user-confirmed recovery after a fresh search finds no worker.
      relaunchUncertain: z.boolean().default(false),
    }),
    output: keyedHandoffResultSchema,
  },
  // Feeds the machine picker on the Specialists page.
  machines_list: {
    input: z.null(),
    output: z.object({
      machines: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
  },
  // Feeds the project picker and scope labels on the Specialists page.
  projects_list: {
    input: z.null(),
    output: z.object({
      projects: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
  },
  // Seeds the model picker for a new specialist.
  default_model: {
    input: z.null(),
    output: modelSelectionSchema.nullable(),
  },
});

/** Realtime channel app.tsx listens on. */
const SPECIALISTS_CHANGED = "specialists-changed";
const MAX_TASK_CHARS = 100_000;

function normalizeName(raw: string): string {
  return raw.trim().replace(/^[@!]/u, "").toLowerCase();
}

function slugifyGroupId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32)
    .replace(/-+$/gu, "");
  return slug;
}

/**
 * Composes a specialist's effective standing prompt from its group's shared
 * `basePrompt` (if any) and the specialist's own `prompt`.
 *
 * Order: group `basePrompt` first, separated by `\n\n---\n\n`, then the
 * specialist's own `prompt`. When the specialist has no group or the group's
 * `basePrompt` is empty, returns the specialist's own `prompt` unchanged.
 */
export function composeSpecialistPrompt(
  specialist: Pick<Specialist, "prompt">,
  group: Pick<SpecialistGroup, "basePrompt"> | null = null,
): string {
  const own = specialist.prompt.trim();
  const base = group?.basePrompt.trim() ?? "";
  if (base === "") return own;
  return [base, "---", own].join("\n\n");
}

/**
 * Names must be unique between global and any individual project, as well as
 * within a project. Two different projects may reuse the same name.
 */
function scopesConflict(a: string | null, b: string | null): boolean {
  return a === null || b === null || a === b;
}

function isVisibleInProject(
  specialist: Pick<Specialist, "projectId">,
  projectId: string | null,
): boolean {
  return (
    specialist.projectId === null ||
    (projectId !== null && specialist.projectId === projectId)
  );
}

function mentionItemId(
  specialist: Pick<Specialist, "name" | "projectId">,
): string {
  return specialist.projectId === null
    ? specialist.name
    : `${specialist.projectId}/${specialist.name}`;
}

function parseMentionItemId(itemId: string): {
  name: string;
  projectId: string | null;
} {
  const slash = itemId.indexOf("/");
  if (slash === -1) {
    return { name: normalizeName(itemId), projectId: null };
  }
  return {
    projectId: itemId.slice(0, slash),
    name: normalizeName(itemId.slice(slash + 1)),
  };
}

/** From a thread, "<specialist> - <thread title>"; else the task's first line. */
function handoffTitle(
  specialist: Specialist,
  task: string,
  parentTitle: string | null,
): string {
  if (parentTitle) return `${specialist.name} - ${parentTitle}`;
  const firstLine = task.trim().split("\n", 1)[0] ?? "";
  const summary =
    firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine;
  return `${specialist.name}: ${summary}`;
}

/** Formats an AI-generated title as "<specialist>: <title>", avoiding double prefixes. */
function formatGeneratedHandoffTitle(
  specialistName: string,
  generatedTitle: string,
): string {
  const trimmed = generatedTitle.trim();
  const escaped = specialistName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = trimmed
    .replace(new RegExp(`^@?${escaped}\\s*[:\\-–—]\\s*`, "i"), "")
    .trim();
  return `${specialistName}: ${(stripped || trimmed).slice(0, 80)}`;
}

const SPECIALIST_UNATTENDED_INSTRUCTIONS = [
  "You are running in a specialist thread delegated by a parent agent/requester—no human user is monitoring this thread.",
  "Never call any ask-user-question or user-input tool (such as `ask_question`, `AskUserQuestion`, `request_user_input`, or `request_user_input_async`)—nobody will see those prompts.",
  "If you have a question, hit a contradiction, or need a decision from the requester, just talk to your parent: stop before any prohibited action and end your turn with your question and options clearly stated in your final message. That message goes straight back to your parent/requester, who can answer you in a follow-up on this same thread.",
].join(" ");

const UNATTENDED_QUESTION_ANSWER =
  "No human user is monitoring this specialist thread—your parent/requester agent is. Do not use ask-user-question tools. To ask your parent a question or resolve an ambiguity, stop before any prohibited action and end your turn with your question and options in your final message; it will be sent straight back to your parent, who can answer you in a follow-up on this same thread.";

/** Returns true for user-question interactions that no human will see on a specialist thread. */
export function isUserQuestionInteraction(interaction: {
  payload: { kind: string };
  origin?: { kind: string; pluginId?: string; rendererId?: string } | null;
}): boolean {
  if (interaction.payload.kind === "user_question") return true;
  if (interaction.origin?.kind === "plugin") {
    if (
      interaction.origin.pluginId === "provider-codex" &&
      interaction.origin.rendererId === "async-question"
    ) {
      return true;
    }
    if (interaction.origin.pluginId === "ask-user-question") {
      return true;
    }
  }
  return false;
}

function handoffPrompt(
  specialist: Specialist,
  task: string,
  parentThreadId: string | null,
  requestedBy: string | null = null,
  machineName: string | null = null,
  projectName: string | null = null,
  group: SpecialistGroup | null = null,
): string {
  const requester =
    parentThreadId !== null ? `Thread ${parentThreadId}` : (requestedBy ?? "A user");
  const from =
    machineName !== null
      ? `${requester} handed you the task below. You run on the machine "${machineName}", in a fresh workspace there, so you do not see the requester's uncommitted changes.`
      : projectName !== null
        ? `${requester} handed you the task below. You run in the project "${projectName}"'s base checkout, not the requester's workspace, so you do not see the requester's uncommitted changes.`
        : parentThreadId !== null
          ? `Thread ${parentThreadId} handed you the task below. You share its workspace, so its files and uncommitted changes are visible to you.`
          : `${requestedBy ?? "A user"} handed you the task below.`;
  return [
    composeSpecialistPrompt(specialist, group),
    "---",
    `You are the "${specialist.name}" specialist. ${from} You have none of the requester's conversation history: work from the task and the workspace. End with one final message that states your result in full, because that message is what gets reported back.`,
    SPECIALIST_UNATTENDED_INSTRUCTIONS,
    "## Task",
    task.trim(),
  ].join("\n\n");
}

function mentionContext(specialist: Specialist): string {
  const about =
    specialist.description === "" ? "" : ` (${specialist.description})`;
  return [
    `The user mentioned the specialist agent @${specialist.name}${about}. This is a request to delegate: hand the work the user is describing to that specialist instead of doing it yourself.`,
    `Call the \`specialist_handoff\` tool with specialist "${specialist.name}" and a task brief. If that tool is not available in this session, run \`bb specialists handoff ${specialist.name} --task "<brief>"\`.`,
    'The specialist runs in a new thread that shares this workspace but sees none of this conversation. Write the brief to stand alone: the goal, the relevant paths, exactly what to look at (for example "the unstaged changes, via git diff"), any constraints, and the result you want back.',
    "The specialist runs on its own configured model. Only if the user explicitly asks for a different model, provider, or reasoning level for this request, pass it as the tool's `model`, `provider`, or `reasoningLevel` (CLI: `--model`, `--provider`, `--reasoning-level`). Never change it on your own.",
    "It also runs on its configured machine, or this thread's machine if it has none. Only if the user names a machine for this request, pass it as the tool's `machine` (CLI: `--machine`); list machines with `bb machine list`. On another machine the specialist gets a fresh workspace and does not see this one's uncommitted changes.",
    "After handing off, tell the user which thread is working on it, referencing it as @thread:<id>. You are notified when that thread finishes; then read its result with `bb thread output <id>` and relay it.",
    `If you already handed work to @${specialist.name} in this thread, send this to that same thread by passing its id as the tool's \`thread\`, so it keeps its context.`,
  ].join("\n\n");
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    childNotifications: {
      type: "select",
      label: "Specialist thread notifications",
      description:
        "Push notification level for specialist threads spawned by another thread or plugin, such as a sage. The requester summarizes their output, so they are muted by default. Inherit uses the Push notifications plugin's child thread setting.",
      options: ["muted", "input-only", "all", "inherit"],
      default: "muted",
    },
  });

  /** Applies the configured level through bb's push-notifications plugin. */
  async function setChildNotifications(threadId: string): Promise<void> {
    const { childNotifications: level } = await settings.get();
    if (level === "inherit") return;
    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "threadNotifications.set",
        input: { threadId, level },
        outputSchema: z.unknown(),
      });
    } catch (cause) {
      // Notifications are a nicety; never fail the handoff over them.
      bb.log.warn(
        `could not set notifications to ${level} on ${threadId}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  async function readGroups(): Promise<SpecialistGroup[]> {
    const stored = (await bb.storage.kv.get<unknown>("specialistGroups")) ?? [];
    if (!Array.isArray(stored)) return [];
    return stored.flatMap((row) => {
      const parsed = specialistGroupSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
  }
  async function writeGroups(groups: SpecialistGroup[]): Promise<void> {
    await bb.storage.kv.set("specialistGroups", groups);
    bb.realtime.publish(SPECIALISTS_CHANGED, { groupCount: groups.length });
  }
  async function findGroup(raw: string): Promise<SpecialistGroup | null> {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const groups = await readGroups();
    const byId = groups.find((each) => each.id === trimmed.toLowerCase());
    if (byId !== undefined) return byId;
    const needle = trimmed.toLowerCase();
    return groups.find((each) => each.name.toLowerCase() === needle) ?? null;
  }
  async function resolveGroup(raw: string): Promise<SpecialistGroup> {
    const group = await findGroup(raw);
    if (group !== null) return group;
    const groups = await readGroups();
    const available = groups.map((each) => `${each.name} (${each.id})`).join(", ");
    throw new Error(
      available === ""
        ? `No specialist group "${raw}". None are set up yet.`
        : `No specialist group "${raw}". Available: ${available}.`,
    );
  }
  async function saveGroup(
    input: z.infer<typeof specialistGroupInputSchema>,
    replaces: string | null,
  ): Promise<SpecialistGroup> {
    const groups = await readGroups();
    const index =
      replaces === null
        ? -1
        : groups.findIndex((each) => each.id === replaces.trim().toLowerCase());
    if (replaces !== null && index === -1) {
      throw new Error(`No specialist group with id "${replaces}".`);
    }
    const derivedId =
      input.id ??
      (index !== -1 ? groups[index]!.id : slugifyGroupId(input.name));
    const parsed = specialistGroupSchema.safeParse({
      id: derivedId,
      name: input.name,
      description: input.description,
      basePrompt: input.basePrompt,
    });
    if (!parsed.success) {
      throw new Error(
        parsed.error.issues[0]?.message ??
          "Invalid specialist group (name must contain letters or digits)",
      );
    }
    const next = parsed.data;
    const idClash = groups.find((each, i) => i !== index && each.id === next.id);
    if (idClash !== undefined) {
      throw new Error(`A specialist group with id "${next.id}" already exists`);
    }
    const nameClash = groups.find(
      (each, i) =>
        i !== index && each.name.toLowerCase() === next.name.toLowerCase(),
    );
    if (nameClash !== undefined) {
      throw new Error(
        `A specialist group named "${nameClash.name}" already exists`,
      );
    }
    const previousId = index === -1 ? null : groups[index]!.id;
    if (index === -1) groups.push(next);
    else groups[index] = next;
    await writeGroups(groups);
    if (previousId !== null && previousId !== next.id) {
      const specialists = await readSpecialists();
      let updatedAny = false;
      const migrated = specialists.map((each) => {
        if (each.groupId !== previousId) return each;
        updatedAny = true;
        return { ...each, groupId: next.id };
      });
      if (updatedAny) await writeSpecialists(migrated);
    }
    return next;
  }
  async function removeGroup(
    rawId: string,
  ): Promise<{ removed: boolean; ungroupedCount: number }> {
    const id = rawId.trim().toLowerCase();
    const groups = await readGroups();
    const remaining = groups.filter((each) => each.id !== id);
    if (remaining.length === groups.length) {
      return { removed: false, ungroupedCount: 0 };
    }
    // Never delete member specialists when removing a group; ungroup them instead.
    const specialists = await readSpecialists();
    let ungroupedCount = 0;
    const ungrouped = specialists.map((each) => {
      if (each.groupId !== id) return each;
      ungroupedCount += 1;
      return { ...each, groupId: null };
    });
    if (ungroupedCount > 0) {
      await writeSpecialists(ungrouped);
    }
    await writeGroups(remaining);
    return { removed: true, ungroupedCount };
  }

  async function readSpecialists(): Promise<Specialist[]> {
    // Persisted values are untrusted: drop rows that no longer parse.
    const stored = (await bb.storage.kv.get<unknown>("specialists")) ?? [];
    if (!Array.isArray(stored)) return [];
    return stored.flatMap((row) => {
      const parsed = specialistSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
  }
  async function writeSpecialists(specialists: Specialist[]): Promise<void> {
    await bb.storage.kv.set("specialists", specialists);
    bb.realtime.publish(SPECIALISTS_CHANGED, { count: specialists.length });
  }
  async function findSpecialist(
    rawName: string,
    projectId: string | null = null,
  ): Promise<Specialist | null> {
    const name = normalizeName(rawName);
    const specialists = await readSpecialists();
    return (
      specialists.find(
        (candidate) =>
          candidate.name === name && isVisibleInProject(candidate, projectId),
      ) ?? null
    );
  }
  async function findSpecialistExact(
    rawName: string,
    projectId: string | null,
  ): Promise<Specialist | null> {
    const name = normalizeName(rawName);
    const specialists = await readSpecialists();
    return (
      specialists.find(
        (candidate) =>
          candidate.name === name && candidate.projectId === projectId,
      ) ?? null
    );
  }
  async function unknownSpecialistMessage(
    rawName: string,
    projectId: string | null = null,
  ): Promise<string> {
    const names = (await readSpecialists())
      .filter((each) => isVisibleInProject(each, projectId))
      .map((each) => each.name);
    return names.length === 0
      ? `No specialist named "${rawName}". None are set up yet: add one on the Specialists page.`
      : `No specialist named "${rawName}". Available: ${names.join(", ")}.`;
  }

  async function saveSpecialist(
    specialist: Specialist,
    replaces: string | SpecialistRef | null,
  ): Promise<Specialist> {
    if (specialist.groupId !== null) {
      const group = await findGroup(specialist.groupId);
      if (group === null) {
        throw new Error(`No specialist group "${specialist.groupId}"`);
      }
      specialist = { ...specialist, groupId: group.id };
    }
    const specialists = await readSpecialists();
    let index = -1;
    if (replaces !== null) {
      if (typeof replaces === "string") {
        const previousName = normalizeName(replaces);
        index = specialists.findIndex(
          (each) =>
            each.name === previousName &&
            each.projectId === specialist.projectId,
        );
        if (index === -1) {
          index = specialists.findIndex((each) => each.name === previousName);
        }
      } else {
        const previousName = normalizeName(replaces.name);
        index = specialists.findIndex(
          (each) =>
            each.name === previousName &&
            each.projectId === replaces.projectId,
        );
      }
    }
    const clash = specialists.find(
      (each, i) =>
        i !== index &&
        each.name === specialist.name &&
        scopesConflict(each.projectId, specialist.projectId),
    );
    if (clash !== undefined) {
      if (clash.projectId === null) {
        throw new Error(
          `A global specialist named "${specialist.name}" already exists`,
        );
      }
      if (specialist.projectId === null) {
        throw new Error(
          `A project-scoped specialist named "${specialist.name}" already exists`,
        );
      }
      throw new Error(
        `A specialist named "${specialist.name}" already exists in this project`,
      );
    }
    if (index === -1) specialists.push(specialist);
    else specialists[index] = specialist;
    await writeSpecialists(specialists);
    return specialist;
  }
  async function removeSpecialist(
    rawName: string,
    projectId?: string | null,
  ): Promise<boolean> {
    const name = normalizeName(rawName);
    const specialists = await readSpecialists();
    const remaining = specialists.filter((each) => {
      if (each.name !== name) return true;
      if (projectId === undefined) return false;
      return each.projectId !== projectId;
    });
    if (remaining.length === specialists.length) return false;
    await writeSpecialists(remaining);
    return true;
  }

  /** Resolves a machine id or unambiguous name (case-insensitive). */
  async function resolveMachine(raw: string): Promise<{ id: string; name: string }> {
    const hosts = await bb.sdk.hosts.list();
    const exact = hosts.find((host) => host.id === raw);
    if (exact) return { id: exact.id, name: exact.name };
    const needle = raw.trim().toLowerCase();
    const named = hosts.filter((host) => host.name.toLowerCase() === needle);
    if (named.length === 1) return { id: named[0]!.id, name: named[0]!.name };
    const available = hosts.map((host) => `${host.name} (${host.id})`).join(", ");
    throw new Error(
      named.length > 1
        ? `More than one machine is named "${raw}". Use its id: ${available}.`
        : `No machine "${raw}". Available: ${available}.`,
    );
  }

  /** Resolves a project id or unambiguous name (case-insensitive), personal included. */
  async function resolveProject(raw: string): Promise<{ id: string; name: string }> {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const exact = projects.find((project) => project.id === raw);
    if (exact) return { id: exact.id, name: exact.name };
    const needle = raw.trim().toLowerCase();
    const named = projects.filter((project) => project.name.toLowerCase() === needle);
    if (named.length === 1) return { id: named[0]!.id, name: named[0]!.name };
    const available = projects
      .map((project) => `${project.name} (${project.id})`)
      .join(", ");
    throw new Error(
      named.length > 1
        ? `More than one project is named "${raw}". Use its id: ${available}.`
        : `No project "${raw}". Available: ${available}.`,
    );
  }

  /** Spawns the specialist's thread and returns its id. */
  async function handoff(args: {
    specialist: Specialist;
    task: string;
    threadId: string | null;
    projectId: string | null;
    /** The workspace to share when there is no parent thread. */
    environmentId?: string | null;
    requestedBy?: string;
    override?: ModelOverride;
    /** Machine id or name for this handoff; overrides the specialist's. */
    machine?: string;
    /**
     * Project id or name to run in. When it differs from the parent's (or the
     * given) project, the specialist runs in that project's default
     * workspace instead of sharing the requester's.
     */
    project?: string;
    /** Another plugin reports the result, as a parent thread would. */
    reportedByCaller?: boolean;
    handoffKey?: string;
    beforeSpawn?: () => void;
  }): Promise<string> {
    const { specialist, task } = args;
    const execution = resolveExecution(specialist, args.override ?? {});
    const parent =
      args.threadId === null
        ? null
        : await bb.sdk.threads.get({ threadId: args.threadId });
    const requesterProjectId = parent?.projectId ?? args.projectId;
    const target =
      args.project === undefined ? null : await resolveProject(args.project);
    // Another project cannot reuse the requester's workspace: start in the
    // target project's default one. The parent stays the parent; bb nests a
    // child from another project under it.
    const otherProject =
      target !== null && target.id !== requesterProjectId ? target : null;
    const projectId = otherProject?.id ?? requesterProjectId;
    if (projectId === null) {
      throw new Error(
        "A handoff needs a thread or project to run in. Run it from a BB thread.",
      );
    }
    const environmentId =
      otherProject !== null
        ? null
        : (parent?.environmentId ?? args.environmentId ?? null);
    const requested = args.machine ?? specialist.hostId;
    const machine = requested === null ? null : await resolveMachine(requested);
    const shared =
      machine === null || environmentId === null
        ? null
        : await bb.sdk.environments.get({ environmentId });
    // Another machine cannot reuse this workspace, so start the same kind of
    // workspace there: personal, a worktree of the default branch, or the
    // project's checkout on that machine.
    const crossMachine =
      machine !== null && (shared === null || shared.hostId !== machine.id);
    const environment = !crossMachine
      ? environmentId === null
        ? { type: "project-default" as const }
        : { type: "reuse" as const, environmentId }
      : {
          type: "host" as const,
          hostId: machine.id,
          workspace:
            shared?.environmentProviderId === "personal-workspace"
              ? { type: "personal" as const }
              : shared?.isWorktree
                ? {
                    type: "managed-worktree" as const,
                    baseBranch: { kind: "default" as const },
                  }
                : { type: "unmanaged" as const, path: null },
        };
    const group =
      specialist.groupId === null
        ? null
        : await findGroup(specialist.groupId);
    args.beforeSpawn?.();
    const thread = await bb.sdk.threads.spawn({
      projectId,
      environment,
      ...(parent === null ? {} : { parentThreadId: parent.id }),
      ...(execution.providerId === null
        ? {}
        : { providerId: execution.providerId }),
      ...(execution.model === null ? {} : { model: execution.model }),
      ...(execution.reasoningLevel === null
        ? {}
        : { reasoningLevel: execution.reasoningLevel }),
      permissionMode: specialist.permissionMode,
      executionInputSources: {
        permissionMode: "explicit" as const,
        ...(execution.providerId ? { providerId: "explicit" as const } : {}),
        ...(execution.model ? { model: "explicit" as const } : {}),
        ...(execution.reasoningLevel
          ? { reasoningLevel: "explicit" as const }
          : {}),
      },
      title: handoffTitle(specialist, task, parent?.title?.trim() || null),
      prompt: handoffPrompt(
        specialist,
        task,
        parent?.id ?? null,
        args.requestedBy ?? null,
        crossMachine ? machine.name : null,
        otherProject?.name ?? null,
        group,
      ),
      pluginMetadata: {
        specialist: specialist.name,
        ...(specialist.projectId === null
          ? {}
          : { specialistProjectId: specialist.projectId }),
        ...(group === null ? {} : { specialistGroupId: group.id }),
        ...(machine === null ? {} : { hostId: machine.id }),
        ...(args.handoffKey === undefined
          ? {}
          : { handoffKey: args.handoffKey }),
        ...(args.override === undefined ||
        Object.keys(args.override).length === 0
          ? {}
          : { override: args.override }),
      },
    });
    await persistExecutionOverride(thread.id, execution, args.override);
    if (parent !== null || args.reportedByCaller === true) {
      await setChildNotifications(thread.id);
    }
    generateHandoffTitle(thread.id, specialist.name);
    bb.log.info(
      `handed off to ${specialist.name} on ${describeModel(execution)}${machine === null ? "" : ` on ${machine.name}`}: ${thread.id}`,
    );
    return thread.id;
  }

  /**
   * Persists explicit model/reasoning overrides onto the thread record via
   * `threads.update` so `threads.model_override` and
   * `threads.reasoning_level_override` reflect per-handoff overrides (BB's
   * `threads.spawn` records them on the turn request event but leaves the
   * thread-level override columns null). Best-effort so a catalog hiccup never
   * breaks the handoff.
   */
  async function persistExecutionOverride(
    threadId: string,
    execution: Pick<Specialist, "model" | "reasoningLevel">,
    override: ModelOverride | undefined,
  ): Promise<void> {
    if (
      override === undefined ||
      (override.model === undefined && override.reasoningLevel === undefined)
    ) {
      return;
    }
    if (typeof bb.sdk.threads.update !== "function") {
      return;
    }
    const patch: { model?: string; reasoningLevel?: string } = {};
    if (execution.model !== null) patch.model = execution.model;
    if (execution.reasoningLevel !== null) {
      patch.reasoningLevel = execution.reasoningLevel;
    }
    if (Object.keys(patch).length === 0) return;
    try {
      await bb.sdk.threads.update({ threadId, ...patch });
    } catch (error) {
      bb.log.warn(
        `failed to persist execution override on ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Replaces the placeholder handoff title in the background with
   * "<specialist>: <BB-generated title>", keeping the placeholder on failure.
   */
  function generateHandoffTitle(threadId: string, specialistName: string): void {
    if (typeof bb.sdk.threads.experimental_regenerateTitle !== "function") {
      return;
    }
    void Promise.resolve()
      .then(() => bb.sdk.threads.experimental_regenerateTitle({ threadId }))
      .then(async (updated) => {
        const raw = updated.title?.trim();
        if (!raw) return;
        const title = formatGeneratedHandoffTitle(specialistName, raw);
        if (title === updated.title) return;
        await bb.sdk.threads.update({ threadId, title });
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        bb.log.warn(
          `could not generate specialist title for ${threadId}: ${message}`,
        );
      });
  }

  function handoffReceipt(
    specialist: Specialist,
    threadId: string,
    execution: Pick<Specialist, "providerId" | "model" | "reasoningLevel">,
  ): string {
    return [
      `Handed off to @${specialist.name} on ${describeModel(execution)} in thread ${threadId} (reference it to the user as @thread:${threadId}).`,
      `You are notified when it finishes. Then read its result with \`bb thread output ${threadId}\` and relay it to the user. Do not do the handed-off work yourself in the meantime.`,
      `For follow-up work for @${specialist.name}, call specialist_handoff again with \`thread: "${threadId}"\` (and \`mode: "steer"\` to redirect an active turn or \`mode: "queue"\` to wait for it to finish) so it keeps its context. Start a new thread only for unrelated work.`,
    ].join("\n");
  }

  function followUpReceipt(
    specialist: Specialist,
    threadId: string,
    delivery: FollowUpDelivery,
    requestedMode: FollowUpMode,
  ): string {
    const headline =
      delivery === "steered"
        ? `Steered @${specialist.name}'s active turn in thread ${threadId} (reference it to the user as @thread:${threadId}).`
        : delivery === "queued"
          ? requestedMode === "steer"
            ? `Queued the follow-up for @${specialist.name} behind its active turn in thread ${threadId} (steering mid-turn was not supported; reference it to the user as @thread:${threadId}).`
            : `Queued the follow-up for @${specialist.name} behind its active turn in thread ${threadId} (reference it to the user as @thread:${threadId}).`
          : `Sent the follow-up to @${specialist.name} in thread ${threadId} (reference it to the user as @thread:${threadId}).`;
    return [
      headline,
      `You are notified when it finishes. Then read its result with \`bb thread output ${threadId}\` and relay it to the user. Do not do the handed-off work yourself in the meantime.`,
    ].join("\n");
  }

  /** Sends a follow-up task to a thread this caller handed to the specialist. */
  async function followUp(args: {
    specialist: Specialist;
    task: string;
    threadId: string;
    callerThreadId: string | null;
    requestedBy?: string;
    mode?: FollowUpMode;
  }): Promise<FollowUpDelivery> {
    const { specialist, task, threadId, callerThreadId, requestedBy } = args;
    const mode: FollowUpMode = args.mode ?? "queue";
    const sdkMode = mode === "steer" ? "steer-if-supported" : "queue-if-active";
    const [thread, batch] = await Promise.all([
      bb.sdk.threads.get({ threadId }),
      bb.sdk.threads.experimental_listPluginMetadata({
        pluginId: "specialists",
        threadIds: [threadId],
      }),
    ]);
    const owner = batch.threads.find((t) => t.threadId === threadId)?.metadata
      .specialist;
    if (owner !== specialist.name) {
      throw new Error(
        `Thread ${threadId} is not a @${specialist.name} handoff. Omit \`thread\` to start a new one.`,
      );
    }
    if (thread.parentThreadId !== callerThreadId) {
      throw new Error(
        `Thread ${threadId} was handed off by another thread. Omit \`thread\` to start a new one.`,
      );
    }
    if (thread.archivedAt !== null) {
      throw new Error(
        `Thread ${threadId} is archived. Omit \`thread\` to start a new one.`,
      );
    }
    const from =
      callerThreadId !== null
        ? `Follow-up task from thread ${callerThreadId}.`
        : requestedBy !== undefined
          ? `Follow-up task from ${requestedBy}.`
          : "Follow-up task.";
    const sendResult = await bb.sdk.threads.send({
      threadId,
      mode: sdkMode,
      input: [
        {
          type: "text",
          text: [
            `${from} Keep what you set up and learned so far, and say if any of it changed.`,
            "## Task",
            task.trim(),
            "End with one final message that states your result in full, because that message is what gets reported back.",
          ].join("\n\n"),
        },
      ],
      ...(callerThreadId === null ? {} : { senderThreadId: callerThreadId }),
    } as unknown as Parameters<typeof bb.sdk.threads.send>[0]);
    const wasActive = thread.status === "active";
    const rawDelivery = (sendResult as { delivery?: unknown } | undefined)
      ?.delivery;
    const delivery: FollowUpDelivery =
      rawDelivery === "queued"
        ? "queued"
        : rawDelivery === "sent"
          ? wasActive && mode === "steer"
            ? "steered"
            : "started"
          : wasActive
            ? mode === "steer"
              ? "steered"
              : "queued"
            : "started";
    bb.log.info(
      `followed up with ${specialist.name}: ${threadId} (mode=${mode}, delivery=${delivery})`,
    );
    return delivery;
  }

  const handoffDb = bb.storage.database();
  handoffDb.exec(
    "CREATE TABLE IF NOT EXISTS keyed_handoffs (key TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT NOT NULL, status TEXT NOT NULL, thread_id TEXT, error TEXT)",
  );
  const handoffQueues = new Map<string, Promise<KeyedHandoffResult>>();
  async function findKeyedWorker(projectId: string, key: string) {
    for (const archived of [false, true]) {
      for (let offset = 0; ; offset += 100) {
        const threads = await bb.sdk.threads.list({
          projectId,
          originPluginId: "specialists",
          includeHidden: true,
          archived,
          limit: 100,
          offset,
        });
        if (!threads.length) break;
        const batch = await bb.sdk.threads.experimental_listPluginMetadata({
          pluginId: "specialists",
          threadIds: threads.map((t) => t.id),
        });
        const match = batch.threads.find((t) => t.metadata.handoffKey === key);
        if (match) return match.threadId;
        if (threads.length < 100) break;
      }
    }
    return null;
  }
  function keyedHandoff(
    input: z.infer<typeof handoffInputSchema> & {
      handoffKey: string;
      parentThreadId: string;
      relaunchUncertain: boolean;
    },
  ): Promise<KeyedHandoffResult> {
    const { handoffKey: key, projectId, parentThreadId } = input;
    const run = async (): Promise<KeyedHandoffResult> => {
      const stored = handoffDb
        .prepare("SELECT * FROM keyed_handoffs WHERE key=?")
        .get(key) as
        | {
            project_id: string;
            parent_id: string;
            status: string;
            thread_id: string | null;
            error: string | null;
          }
        | undefined;
      if (
        stored &&
        (stored.project_id !== projectId || stored.parent_id !== parentThreadId)
      )
        throw new Error("That handoff key belongs to a different task");
      const save = (
        status: "reserved" | KeyedHandoffResult["status"],
        threadId: string | null,
        error: string | null,
      ) => {
        handoffDb
          .prepare(
            "INSERT INTO keyed_handoffs (key,project_id,parent_id,status,thread_id,error) VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET status=excluded.status,thread_id=excluded.thread_id,error=excluded.error",
          )
          .run(key, projectId, parentThreadId, status, threadId, error);
      };
      if (stored?.status === "started")
        return { status: "started", threadId: stored.thread_id, error: null };
      const previous = await findKeyedWorker(projectId, key);
      if (previous) {
        save("started", previous, null);
        return { status: "started", threadId: previous, error: null };
      }
      if (stored?.status === "uncertain" && !input.relaunchUncertain)
        return {
          status: "uncertain",
          threadId: null,
          error:
            "The spawn outcome is unconfirmed. Recovery found no worker yet; no duplicate will be launched.",
        };
      save("reserved", null, null);
      let spawnAttempted = false;
      try {
        const specialist = await findSpecialist(input.specialist, projectId);
        if (!specialist)
          throw new Error(
            await unknownSpecialistMessage(input.specialist, projectId),
          );
        const threadId = await handoff({
          specialist,
          task: input.task,
          threadId: parentThreadId,
          projectId,
          environmentId: input.environmentId,
          requestedBy: input.requestedBy,
          override: input.override,
          machine: input.machine,
          handoffKey: key,
          reportedByCaller: true,
          beforeSpawn() {
            spawnAttempted = true;
            save("uncertain", null, null);
          },
        });
        save("started", threadId, null);
        return { status: "started", threadId, error: null };
      } catch (error) {
        const value = error as {
          status?: unknown;
          statusCode?: unknown;
        } | null;
        const rejected =
          error instanceof z.ZodError ||
          (value &&
            [400, 401, 403, 404, 409, 422].includes(
              Number(value.status ?? value.statusCode),
            ));
        const status = !spawnAttempted || rejected ? "failed" : "uncertain";
        const message = error instanceof Error ? error.message : String(error);
        save(status, null, message);
        return { status, threadId: null, error: message };
      }
    };
    const next = (handoffQueues.get(key) ?? Promise.resolve()).then(run, run);
    handoffQueues.set(key, next);
    void next
      .finally(() => {
        if (handoffQueues.get(key) === next) handoffQueues.delete(key);
      })
      .catch(() => {});
    return next;
  }

  bb.rpc.register(rpcContract, {
    specialists_handoff_capabilities: () => ({
      keyedHandoffVersion: 1 as const,
    }),
    specialists_handoff_keyed: keyedHandoff,
    specialists_list: async () => ({ specialists: await readSpecialists() }),
    specialists_save: ({ specialist, replaces }) =>
      saveSpecialist(specialist, replaces),
    specialists_remove: async ({ name, projectId }) => ({
      removed: await removeSpecialist(name, projectId),
    }),
    groups_list: async () => ({ groups: await readGroups() }),
    groups_save: ({ group, replaces }) => saveGroup(group, replaces),
    groups_remove: ({ id }) => removeGroup(id),
    specialists_handoff: async ({
      specialist: name,
      task,
      projectId,
      environmentId,
      requestedBy,
      parentThreadId,
      handoffKey,
      override,
      machine,
      thread,
      mode,
    }) => {
      const specialist = await findSpecialist(name, projectId);
      if (specialist === null) {
        throw new Error(await unknownSpecialistMessage(name, projectId));
      }
      if (thread !== undefined) {
        if (
          override !== undefined ||
          machine !== undefined ||
          handoffKey !== undefined
        ) {
          throw new Error(
            "A follow-up runs on the thread's existing model and machine. Omit override, machine and handoffKey, or omit `thread` to start a new handoff.",
          );
        }
        const delivery = await followUp({
          specialist,
          task,
          threadId: thread,
          callerThreadId: parentThreadId ?? null,
          requestedBy,
          ...(mode === undefined ? {} : { mode }),
        });
        return { threadId: thread, delivery };
      }
      if (mode !== undefined) {
        throw new Error(
          "Follow-up `mode` only applies when `thread` is provided. Omit `mode` to start a new handoff.",
        );
      }
      const threadId = await handoff({
        specialist,
        task,
        threadId: parentThreadId ?? null,
        projectId,
        environmentId,
        requestedBy,
        handoffKey,
        ...(override === undefined ? {} : { override }),
        ...(machine === undefined ? {} : { machine }),
        reportedByCaller: true,
      });
      return { threadId, delivery: "started" as const };
    },
    machines_list: async () => ({
      machines: (await bb.sdk.hosts.list()).map((host) => ({
        id: host.id,
        name: host.name,
      })),
    }),
    projects_list: async () => ({
      projects: (await bb.sdk.projects.list({ includePersonal: true })).map(
        (project) => ({
          id: project.id,
          name: project.name,
        }),
      ),
    }),
    default_model: async () => {
      const providers = await bb.sdk.providers.list();
      const provider =
        providers.find((each) => each.id === "claude-code" && each.available) ??
        providers.find((each) => each.available);
      if (provider === undefined) return null;
      const { models } = await bb.sdk.providers.models({
        providerId: provider.id,
      });
      const model = models.find((each) => each.isDefault) ?? models[0];
      if (model === undefined) return null;
      const parsedReasoning = reasoningLevelSchema.safeParse(
        model.defaultReasoningEffort,
      );
      return {
        providerId: provider.id,
        model: model.model,
        reasoningLevel: parsedReasoning.success
          ? parsedReasoning.data
          : "medium",
      };
    },
  });

  bb.ui.registerMentionProvider({
    id: "specialist",
    label: "Specialists",
    triggers: ["@", "!"],
    async search({ query, projectId }) {
      const needle = query.trim().toLowerCase();
      const specialists = await readSpecialists();
      return specialists
        .filter(
          (each) =>
            isVisibleInProject(each, projectId) &&
            (each.name.includes(needle) ||
              each.description.toLowerCase().includes(needle)),
        )
        .map((each) => ({
          id: mentionItemId(each),
          title: each.name,
          ...(each.description === "" ? {} : { subtitle: each.description }),
          icon: "Bot",
        }));
    },
    // Runs at send time; a throw blocks the send with this message.
    async resolve(itemId) {
      const { name, projectId } = parseMentionItemId(itemId);
      const specialist = await findSpecialistExact(name, projectId);
      if (specialist === null) {
        throw new Error(await unknownSpecialistMessage(name, projectId));
      }
      return { context: mentionContext(specialist) };
    },
  });

  bb.agents.registerTool({
    name: "specialist_handoff",
    description:
      "Hand work off to a specialist agent. Spawns a child thread that runs the specialist on its own model in this thread's workspace (or a fresh one when it runs on another machine), and returns that thread's id. Use it when the user @mentions a specialist or asks for one by name. For follow-up work for a specialist you already handed off to, pass that thread's id as `thread` so it keeps its context instead of starting over.",
    presentation: {
      label: {
        pending: "Handing off to specialist",
        completed: "Handed off to specialist",
      },
    },
    parameters: z.object({
      specialist: z
        .string()
        .min(1)
        .describe("The specialist's name, as mentioned (without the @ or !)."),
      task: z
        .string()
        .trim()
        .min(1)
        .max(MAX_TASK_CHARS)
        .describe(
          "A self-contained brief. The specialist sees this workspace but none of this conversation: give the goal, relevant paths, what to inspect, constraints, and the result you want back.",
        ),
      model: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Only when the user explicitly asks for it: a model id for this handoff only (see `bb provider models <provider>`). Omit to use the specialist's model.",
        ),
      provider: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Only when the user explicitly asks for it: a provider id for this handoff only (see `bb provider list`). Omit to keep the specialist's provider.",
        ),
      reasoningLevel: reasoningLevelSchema
        .optional()
        .describe(
          "Only when the user explicitly asks for it: a reasoning level id the model lists (for example low, medium, high, xhigh, max, ultra, persistent) for this handoff only. Omit to use the specialist's.",
        ),
      machine: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Only when the user names one: the machine id or name to run this handoff on (see `bb machine list`). Omit to use the specialist's machine, or this thread's.",
        ),
      project: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Only for work in a different project than this thread's: the project id or name (case-insensitive) to run in. The specialist then runs in that project's base checkout instead of this workspace, and does not see this workspace's uncommitted changes. Omit to share this thread's workspace.",
        ),
      thread: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "The id of a thread you already handed off to this specialist. Sends the task there as a follow-up, so it keeps its context (devices, files, findings). Prefer this for follow-ups; omit it to start a new thread for unrelated work. Cannot be combined with model, provider, reasoningLevel, machine or project.",
        ),
      mode: followUpModeSchema
        .optional()
        .describe(
          'Only valid with `thread`: how to deliver the follow-up if the specialist is still running a turn. Use "steer" to inject into the active turn right away (for scope changes, course corrections, or urgent updates to in-flight work; falls back to queueing if the provider does not support steering, or starts a new turn if idle). Use "queue" (default) to wait until the current turn finishes before starting this follow-up (for independent next steps).',
        ),
    }),
    async execute(
      {
        specialist: name,
        task,
        model,
        provider,
        reasoningLevel,
        machine,
        project,
        thread,
        mode,
      },
      { threadId, projectId },
    ) {
      const override = {
        ...(provider === undefined ? {} : { providerId: provider }),
        ...(model === undefined ? {} : { model }),
        ...(reasoningLevel === undefined ? {} : { reasoningLevel }),
      };
      if (thread !== undefined) {
        if (
          Object.keys(override).length > 0 ||
          machine !== undefined ||
          project !== undefined
        ) {
          return {
            content: [
              {
                type: "text",
                text: "A follow-up runs on the thread's existing model, machine and project. Omit model, provider, reasoningLevel, machine and project, or omit `thread` to start a new handoff.",
              },
            ],
            isError: true,
          };
        }
        let specialist = await findSpecialist(name, projectId);
        if (specialist === null) {
          const targetThread = await bb.sdk.threads
            .get({ threadId: thread })
            .catch(() => null);
          if (targetThread !== null) {
            specialist = await findSpecialist(name, targetThread.projectId);
          }
        }
        if (specialist === null) {
          return {
            content: [
              {
                type: "text",
                text: await unknownSpecialistMessage(name, projectId),
              },
            ],
            isError: true,
          };
        }
        let delivery: FollowUpDelivery;
        try {
          delivery = await followUp({
            specialist,
            task,
            threadId: thread,
            callerThreadId: threadId,
            ...(mode === undefined ? {} : { mode }),
          });
        } catch (error) {
          return {
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : String(error),
              },
            ],
            isError: true,
          };
        }
        return followUpReceipt(specialist, thread, delivery, mode ?? "queue");
      }
      if (mode !== undefined) {
        return {
          content: [
            {
              type: "text",
              text: "Follow-up `mode` only applies when `thread` is provided. Omit `mode` to start a new handoff.",
            },
          ],
          isError: true,
        };
      }
      const targetProjectId =
        project === undefined
          ? projectId
          : (await resolveProject(project)).id;
      const specialist = await findSpecialist(name, targetProjectId);
      if (specialist === null) {
        return {
          content: [
            {
              type: "text",
              text: await unknownSpecialistMessage(name, targetProjectId),
            },
          ],
          isError: true,
        };
      }
      const childId = await handoff({
        specialist,
        task,
        threadId,
        projectId,
        override,
        ...(machine === undefined ? {} : { machine }),
        ...(project === undefined ? {} : { project }),
      });
      return handoffReceipt(
        specialist,
        childId,
        resolveExecution(specialist, override),
      );
    },
  });

  bb.agents.configure((ctx) => ({
    tools: ["specialist_handoff"],
    skills: ["specialists"],
    ...(ctx.origin.pluginId === "specialists"
      ? { instructions: SPECIALIST_UNATTENDED_INSTRUCTIONS }
      : {}),
  }));

  bb.events.on("interaction.pending", async ({ thread, interaction }) => {
    if (thread.originPluginId !== "specialists") return;
    if (interaction.status !== "pending") return;
    if (!isUserQuestionInteraction(interaction)) return;

    if (
      interaction.payload.kind === "user_question" &&
      interaction.payload.questions.length > 0 &&
      interaction.payload.questions.every((q) => q.allowFreeText)
    ) {
      const answers = Object.fromEntries(
        interaction.payload.questions.map((q) => [
          q.id,
          { selected: [], freeText: UNATTENDED_QUESTION_ANSWER },
        ]),
      );
      try {
        await bb.sdk.threads.interactions.resolve({
          threadId: thread.id,
          interactionId: interaction.id,
          resolution: { kind: "user_answer", answers },
        });
        bb.log.warn(
          `auto-answered user_question interaction ${interaction.id} on unattended specialist thread ${thread.id}`,
        );
        return;
      } catch (err) {
        bb.log.warn(
          `failed to auto-answer user_question ${interaction.id} on specialist thread ${thread.id}, falling back to cancel: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    try {
      await bb.sdk.threads.interactions.cancel({
        threadId: thread.id,
        interactionId: interaction.id,
      });
      bb.log.warn(
        `auto-cancelled user-question interaction ${interaction.id} on unattended specialist thread ${thread.id}`,
      );
    } catch (err) {
      bb.log.warn(
        `failed to cancel user-question interaction ${interaction.id} on specialist thread ${thread.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  function describeModel(
    specialist: Pick<Specialist, "providerId" | "model" | "reasoningLevel">,
  ): string {
    if (specialist.model === null) return "project default";
    const provider =
      specialist.providerId === null ? "" : `${specialist.providerId}/`;
    const reasoning =
      specialist.reasoningLevel === null
        ? ""
        : ` (${specialist.reasoningLevel})`;
    return `${provider}${specialist.model}${reasoning}`;
  }
  async function projectLabel(projectId: string | null): Promise<string> {
    if (projectId === null) return "global";
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    return (
      projects.find((project) => project.id === projectId)?.name ??
      `${projectId} (missing)`
    );
  }
  async function requireSpecialist(
    rawName: string,
    opts?: {
      project?: string;
      global?: boolean;
      ctxProjectId?: string;
      /** When true (handoff), only match global + target project. */
      strictScope?: boolean;
    },
  ): Promise<Specialist> {
    if (opts?.project !== undefined && opts?.global === true) {
      throw new PluginCliError("Cannot combine --project with --global.", {
        code: "invalid_value",
      });
    }
    const name = normalizeName(rawName);
    if (opts?.global === true) {
      const specialist = await findSpecialistExact(name, null);
      if (specialist === null) {
        throw new PluginCliError(`No global specialist named "${rawName}".`, {
          code: "specialist_not_found",
          hint: "Run `bb specialists list --all` to see all specialists.",
        });
      }
      return specialist;
    }
    if (opts?.project !== undefined) {
      const target = await requireProject(opts.project);
      const specialist = opts.strictScope
        ? await findSpecialist(name, target.id)
        : await findSpecialistExact(name, target.id);
      if (specialist === null) {
        throw new PluginCliError(
          opts.strictScope
            ? await unknownSpecialistMessage(rawName, target.id)
            : `No specialist named "${rawName}" in project "${target.name}".`,
          {
            code: "specialist_not_found",
            hint: "Run `bb specialists list --all` to see all specialists.",
          },
        );
      }
      return specialist;
    }
    const ctxProjectId = opts?.ctxProjectId ?? null;
    const inScope = await findSpecialist(name, ctxProjectId);
    if (inScope !== null) return inScope;
    if (opts?.strictScope) {
      throw new PluginCliError(
        await unknownSpecialistMessage(rawName, ctxProjectId),
        {
          code: "specialist_not_found",
          hint: "Run `bb specialists list` to see the names.",
        },
      );
    }
    const allMatches = (await readSpecialists()).filter(
      (each) => each.name === name,
    );
    if (allMatches.length === 1) return allMatches[0]!;
    if (allMatches.length > 1) {
      const labels = await Promise.all(
        allMatches.map((each) => projectLabel(each.projectId)),
      );
      throw new PluginCliError(
        `Multiple projects have a specialist named "${rawName}" (${labels.join(", ")}). Pass --project <id-or-name> to choose one.`,
        { code: "ambiguous_specialist" },
      );
    }
    throw new PluginCliError(await unknownSpecialistMessage(rawName, ctxProjectId), {
      code: "specialist_not_found",
      hint: "Run `bb specialists list --all` to see the names.",
    });
  }
  const jsonOption = {
    type: "boolean",
    description: "Emit machine-readable JSON",
  } as const;
  async function machineLabel(hostId: string | null): Promise<string> {
    if (hostId === null) return "requester's machine";
    const hosts = await bb.sdk.hosts.list();
    return hosts.find((host) => host.id === hostId)?.name ?? `${hostId} (missing)`;
  }
  async function requireMachine(raw: string): Promise<{ id: string; name: string }> {
    try {
      return await resolveMachine(raw);
    } catch (cause) {
      throw new PluginCliError(cause instanceof Error ? cause.message : String(cause), {
        code: "machine_not_found",
        hint: "Run `bb machine list` to see machine names and ids.",
      });
    }
  }
  async function requireProject(raw: string): Promise<{ id: string; name: string }> {
    try {
      return await resolveProject(raw);
    } catch (cause) {
      throw new PluginCliError(cause instanceof Error ? cause.message : String(cause), {
        code: "project_not_found",
        hint: "Run `bb project list` to see project names and ids.",
      });
    }
  }
  async function requireGroup(raw: string): Promise<SpecialistGroup> {
    try {
      return await resolveGroup(raw);
    } catch (cause) {
      throw new PluginCliError(cause instanceof Error ? cause.message : String(cause), {
        code: "group_not_found",
        hint: "Run `bb specialists group list` to see available groups.",
      });
    }
  }
  async function groupLabel(groupId: string | null): Promise<string> {
    if (groupId === null) return "none";
    const group = await findGroup(groupId);
    return group === null ? `${groupId} (missing)` : `${group.name} (${group.id})`;
  }
  const nameArg = {
    name: "name",
    description: "Specialist name (a leading @ is ignored)",
    required: true,
  } as const;

  bb.cli.register(
    defineCli({
      name: "specialists",
      summary: "Manage specialist agents and hand work off to them",
      commands: {
        list: cliCommand({
          summary: "List specialists",
          options: {
            project: {
              type: "string",
              description: "Only show specialists scoped to this project (id or name)",
            },
            global: {
              type: "boolean",
              description: "Only show global specialists",
            },
            all: {
              type: "boolean",
              description: "Show all specialists across global and every project",
            },
            group: {
              type: "string",
              description: "Only show specialists in this group (id or name)",
            },
            json: jsonOption,
          },
          async run(input, ctx) {
            const { project, global: globalOnly, all, group: rawGroup } = input.options;
            const filterCount =
              (project !== undefined ? 1 : 0) +
              (globalOnly === true ? 1 : 0) +
              (all === true ? 1 : 0);
            if (filterCount > 1) {
              throw new PluginCliError(
                "Cannot combine --project, --global, and --all.",
                { code: "invalid_value" },
              );
            }
            const stored = await readSpecialists();
            let specialists: Specialist[];
            if (all === true) {
              specialists = stored;
            } else if (globalOnly === true) {
              specialists = stored.filter((each) => each.projectId === null);
            } else if (project !== undefined) {
              const target = await requireProject(project);
              specialists = stored.filter(
                (each) => each.projectId === target.id,
              );
            } else if (ctx.projectId !== undefined) {
              specialists = stored.filter((each) =>
                isVisibleInProject(each, ctx.projectId ?? null),
              );
            } else {
              specialists = stored;
            }
            if (rawGroup !== undefined) {
              const targetGroup = await requireGroup(rawGroup);
              specialists = specialists.filter(
                (each) => each.groupId === targetGroup.id,
              );
            }
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(specialists) };
            }
            const groups = await readGroups();
            const groupNameById = new Map(groups.map((g) => [g.id, g.name]));
            return {
              exitCode: 0,
              stdout:
                specialists.length === 0
                  ? "No specialists. Add one on the Specialists page or with `bb specialists add`."
                  : (
                      await Promise.all(
                        specialists.map(async (each) => {
                          const groupPrefix =
                            each.groupId === null
                              ? ""
                              : `group: ${groupNameById.get(each.groupId) ?? each.groupId}, `;
                          const scope =
                            each.projectId === null
                              ? ""
                              : `project: ${await projectLabel(each.projectId)}, `;
                          const machine =
                            each.hostId === null
                              ? ""
                              : `, on ${await machineLabel(each.hostId)}`;
                          return `@${each.name}  [${groupPrefix}${scope}${describeModel(each)}, ${each.permissionMode}${machine}]  ${each.description}`;
                        }),
                      )
                    ).join("\n"),
            };
          },
        }),
        show: cliCommand({
          summary: "Show one specialist, including its prompt",
          positionals: [nameArg],
          options: {
            project: {
              type: "string",
              description: "Project id or name when selecting a project-scoped specialist",
            },
            global: {
              type: "boolean",
              description: "Select the global specialist",
            },
            "effective-prompt": {
              type: "boolean",
              aliases: ["composed"],
              description:
                "Show the effective prompt composed with the specialist's group base prompt",
            },
            json: jsonOption,
          },
          async run(input, ctx) {
            const specialist = await requireSpecialist(input.positionals.name, {
              project: input.options.project,
              global: input.options.global,
              ctxProjectId: ctx.projectId,
            });
            const group =
              specialist.groupId === null
                ? null
                : await findGroup(specialist.groupId);
            const showEffective = input.options["effective-prompt"] === true;
            const effectivePrompt = composeSpecialistPrompt(specialist, group);
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify(
                  showEffective
                    ? { ...specialist, effectivePrompt }
                    : specialist,
                ),
              };
            }
            return {
              exitCode: 0,
              stdout: [
                `@${specialist.name}`,
                `Scope: ${await projectLabel(specialist.projectId)}`,
                `Group: ${await groupLabel(specialist.groupId)}`,
                `Description: ${specialist.description}`,
                `Model: ${describeModel(specialist)}`,
                `Permissions: ${specialist.permissionMode}`,
                `Machine: ${await machineLabel(specialist.hostId)}`,
                "",
                showEffective ? effectivePrompt : specialist.prompt,
              ].join("\n"),
            };
          },
        }),
        add: cliCommand({
          summary: "Add a specialist, or replace the one with the same name",
          positionals: [nameArg],
          options: {
            description: {
              type: "string",
              description:
                "One line on what the specialist is for (max 300 chars)",
              default: "",
            },
            prompt: {
              type: "string",
              description:
                "The specialist's standing instructions (may span lines)",
              required: true,
            },
            provider: {
              type: "string",
              description:
                "Provider id (see `bb provider list`); omit for the project default",
            },
            model: {
              type: "string",
              description:
                "Model id (see `bb provider models`); omit for the project default",
            },
            "reasoning-level": {
              type: "string",
              aliases: ["reasoning", "effort"],
              description:
                "Reasoning level id the model lists (e.g. low, medium, high, xhigh, max, ultra, persistent); omit for the model default",
            },
            "permission-mode": {
              type: "enum",
              values: PERMISSION_MODES,
              aliases: ["permissions"],
              description:
                "What the specialist's thread may do without asking",
              default: "full",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine id or name to run on (see `bb machine list`); omit to follow the requester's machine",
            },
            project: {
              type: "string",
              description:
                "Project id or name to scope this specialist to (see `bb project list`); omit for global",
            },
            group: {
              type: "string",
              description:
                "Specialist group id or name (see `bb specialists group list`); omit for ungrouped",
            },
            json: jsonOption,
          },
          async run(input) {
            const machine =
              input.options.machine === undefined
                ? null
                : await requireMachine(input.options.machine);
            const project =
              input.options.project === undefined
                ? null
                : await requireProject(input.options.project);
            const group =
              input.options.group === undefined
                ? null
                : await requireGroup(input.options.group);
            const parsed = specialistSchema.safeParse({
              name: normalizeName(input.positionals.name),
              description: input.options.description,
              prompt: input.options.prompt,
              providerId: input.options.provider ?? null,
              model: input.options.model ?? null,
              reasoningLevel: input.options["reasoning-level"] ?? null,
              permissionMode: input.options["permission-mode"],
              hostId: machine?.id ?? null,
              projectId: project?.id ?? null,
              groupId: group?.id ?? null,
            });
            if (!parsed.success) {
              throw new PluginCliError(
                parsed.error.issues[0]?.message ?? "Invalid specialist",
                { code: "invalid_value" },
              );
            }
            let saved: Specialist;
            try {
              saved = await saveSpecialist(parsed.data, {
                name: parsed.data.name,
                projectId: parsed.data.projectId,
              });
            } catch (cause) {
              throw new PluginCliError(
                cause instanceof Error ? cause.message : String(cause),
                { code: "already_exists" },
              );
            }
            const scopeSuffix =
              project === null ? "" : `, project ${project.name}`;
            const groupSuffix =
              group === null ? "" : `, group ${group.name}`;
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(saved)
                : `Saved @${saved.name} [${describeModel(saved)}${machine === null ? "" : `, on ${machine.name}`}${scopeSuffix}${groupSuffix}]`,
            };
          },
        }),
        update: cliCommand({
          summary:
            "Update an existing specialist in place (omitted fields stay as they are)",
          positionals: [nameArg],
          options: {
            rename: {
              type: "string",
              aliases: ["name"],
              description: "New specialist name (a leading @ is ignored)",
            },
            description: {
              type: "string",
              description:
                "One line on what the specialist is for (max 300 chars; pass \"\" to clear)",
            },
            prompt: {
              type: "string",
              description:
                "The specialist's standing instructions (may span lines)",
            },
            provider: {
              type: "string",
              description:
                "Provider id (see `bb provider list`); switching provider without --model clears the saved model",
            },
            model: {
              type: "string",
              description: "Model id (see `bb provider models`)",
            },
            "reasoning-level": {
              type: "string",
              aliases: ["reasoning", "effort"],
              description:
                "Reasoning level id the model lists (e.g. low, medium, high, xhigh, max, ultra, persistent)",
            },
            "permission-mode": {
              type: "enum",
              values: PERMISSION_MODES,
              aliases: ["permissions"],
              description: "What the specialist's thread may do without asking",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine id or name to run on (see `bb machine list`)",
            },
            "clear-provider": {
              type: "boolean",
              description:
                "Clear the saved provider (and model, unless --model is passed) to use the project default",
            },
            "clear-model": {
              type: "boolean",
              description:
                "Clear the saved model to use the provider or project default",
            },
            "clear-reasoning-level": {
              type: "boolean",
              aliases: ["clear-reasoning", "clear-effort"],
              description:
                "Clear the saved reasoning level to use the model default",
            },
            "clear-machine": {
              type: "boolean",
              aliases: ["clear-host"],
              description:
                "Clear the pinned machine so the specialist follows the requester's machine",
            },
            scope: {
              type: "string",
              description:
                "Project id or name of the existing specialist to update, when multiple projects share the same name",
            },
            project: {
              type: "string",
              description:
                "Scope this specialist to a project (id or name, see `bb project list`)",
            },
            "clear-project": {
              type: "boolean",
              aliases: ["global"],
              description:
                "Clear the project scope so the specialist becomes global",
            },
            group: {
              type: "string",
              description:
                "Assign this specialist to a group (id or name, see `bb specialists group list`)",
            },
            "clear-group": {
              type: "boolean",
              description: "Remove this specialist from its group",
            },
            json: jsonOption,
          },
          async run(input, ctx) {
            const existing = await requireSpecialist(input.positionals.name, {
              project: input.options.scope,
              ctxProjectId: ctx.projectId,
            });
            const {
              rename,
              description,
              prompt,
              provider,
              model,
              machine: rawMachine,
              project: rawProject,
              group: rawGroup,
            } = input.options;
            const rawReasoningLevel = input.options["reasoning-level"];
            const permissionMode = input.options["permission-mode"];
            const clearProvider = input.options["clear-provider"] === true;
            const clearModel = input.options["clear-model"] === true;
            const clearReasoningLevel =
              input.options["clear-reasoning-level"] === true;
            const clearMachine = input.options["clear-machine"] === true;
            const clearProject = input.options["clear-project"] === true;
            const clearGroup = input.options["clear-group"] === true;

            if (provider !== undefined && clearProvider) {
              throw new PluginCliError(
                "Cannot combine --provider with --clear-provider.",
                { code: "invalid_value" },
              );
            }
            if (model !== undefined && clearModel) {
              throw new PluginCliError(
                "Cannot combine --model with --clear-model.",
                { code: "invalid_value" },
              );
            }
            if (rawReasoningLevel !== undefined && clearReasoningLevel) {
              throw new PluginCliError(
                "Cannot combine --reasoning-level with --clear-reasoning-level.",
                { code: "invalid_value" },
              );
            }
            if (rawMachine !== undefined && clearMachine) {
              throw new PluginCliError(
                "Cannot combine --machine with --clear-machine.",
                { code: "invalid_value" },
              );
            }
            if (rawProject !== undefined && clearProject) {
              throw new PluginCliError(
                "Cannot combine --project with --clear-project.",
                { code: "invalid_value" },
              );
            }
            if (rawGroup !== undefined && clearGroup) {
              throw new PluginCliError(
                "Cannot combine --group with --clear-group.",
                { code: "invalid_value" },
              );
            }

            const hasChange =
              rename !== undefined ||
              description !== undefined ||
              prompt !== undefined ||
              provider !== undefined ||
              model !== undefined ||
              rawReasoningLevel !== undefined ||
              permissionMode !== undefined ||
              rawMachine !== undefined ||
              rawProject !== undefined ||
              rawGroup !== undefined ||
              clearProvider ||
              clearModel ||
              clearReasoningLevel ||
              clearMachine ||
              clearProject ||
              clearGroup;
            if (!hasChange) {
              throw new PluginCliError("No changes specified.", {
                code: "invalid_value",
                hint: "Pass at least one option to update (e.g. --prompt, --description, --model, --rename, --project, --group).",
              });
            }

            const resolvedMachine =
              rawMachine === undefined
                ? null
                : await requireMachine(rawMachine);
            const resolvedProject =
              rawProject === undefined
                ? null
                : await requireProject(rawProject);
            const resolvedGroup =
              rawGroup === undefined ? null : await requireGroup(rawGroup);
            const nextProviderId = clearProvider
              ? null
              : provider === undefined
                ? existing.providerId
                : provider;
            const providerChanged = nextProviderId !== existing.providerId;
            const nextModel = clearModel
              ? null
              : model !== undefined
                ? model
                : providerChanged
                  ? null
                  : existing.model;
            const nextReasoningLevel = clearReasoningLevel
              ? null
              : rawReasoningLevel === undefined
                ? existing.reasoningLevel
                : rawReasoningLevel;
            const nextHostId = clearMachine
              ? null
              : resolvedMachine !== null
                ? resolvedMachine.id
                : existing.hostId;
            const nextProjectId = clearProject
              ? null
              : resolvedProject !== null
                ? resolvedProject.id
                : existing.projectId;
            const nextGroupId = clearGroup
              ? null
              : resolvedGroup !== null
                ? resolvedGroup.id
                : existing.groupId;

            const parsed = specialistSchema.safeParse({
              name: rename === undefined ? existing.name : normalizeName(rename),
              description:
                description === undefined ? existing.description : description,
              prompt: prompt === undefined ? existing.prompt : prompt,
              providerId: nextProviderId,
              model: nextModel,
              reasoningLevel: nextReasoningLevel,
              permissionMode:
                permissionMode === undefined
                  ? existing.permissionMode
                  : permissionMode,
              hostId: nextHostId,
              projectId: nextProjectId,
              groupId: nextGroupId,
            });
            if (!parsed.success) {
              throw new PluginCliError(
                parsed.error.issues[0]?.message ?? "Invalid specialist",
                { code: "invalid_value" },
              );
            }

            let saved: Specialist;
            try {
              saved = await saveSpecialist(parsed.data, {
                name: existing.name,
                projectId: existing.projectId,
              });
            } catch (cause) {
              throw new PluginCliError(
                cause instanceof Error ? cause.message : String(cause),
                { code: "already_exists" },
              );
            }

            const machineSuffix =
              saved.hostId === null
                ? ""
                : `, on ${resolvedMachine?.name ?? (await machineLabel(saved.hostId))}`;
            const scopeSuffix =
              saved.projectId === null
                ? ""
                : `, project ${resolvedProject?.name ?? (await projectLabel(saved.projectId))}`;
            const groupSuffix =
              saved.groupId === null
                ? ""
                : `, group ${resolvedGroup?.name ?? (await findGroup(saved.groupId))?.name ?? saved.groupId}`;
            const label =
              saved.name === existing.name
                ? `@${saved.name}`
                : `@${existing.name} -> @${saved.name}`;
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(saved)
                : `Updated ${label} [${describeModel(saved)}${machineSuffix}${scopeSuffix}${groupSuffix}]`,
            };
          },
        }),
        remove: cliCommand({
          summary: "Remove a specialist",
          positionals: [nameArg],
          options: {
            project: {
              type: "string",
              description: "Project id or name when removing a project-scoped specialist",
            },
            global: {
              type: "boolean",
              description: "Remove the global specialist",
            },
            json: jsonOption,
          },
          async run(input, ctx) {
            const specialist = await requireSpecialist(input.positionals.name, {
              project: input.options.project,
              global: input.options.global,
              ctxProjectId: ctx.projectId,
            });
            await removeSpecialist(specialist.name, specialist.projectId);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({
                    removed: true,
                    name: specialist.name,
                    projectId: specialist.projectId,
                  })
                : `Removed @${specialist.name}`,
            };
          },
        }),
        handoff: cliCommand({
          summary:
            "Spawn a thread that runs a specialist on a task, as a child of the current thread",
          positionals: [nameArg],
          options: {
            task: {
              type: "string",
              description:
                "Self-contained task brief, may span lines (max 100000 chars)",
              aliases: ["prompt", "brief"],
              required: true,
            },
            provider: {
              type: "string",
              description:
                "Provider id for this handoff only; omit to keep the specialist's",
            },
            model: {
              type: "string",
              description:
                "Model id for this handoff only; omit to use the specialist's (a new --provider without --model uses that provider's default)",
            },
            "reasoning-level": {
              type: "string",
              aliases: ["reasoning", "effort"],
              description:
                "Reasoning level id the model lists for this handoff only; omit to use the specialist's",
            },
            machine: {
              type: "string",
              aliases: ["host"],
              description:
                "Machine id or name for this handoff only (see `bb machine list`); omit to use the specialist's, or this thread's",
            },
            project: {
              type: "string",
              description:
                "Project id or name to run in when it differs from this thread's; the specialist then runs in that project's base checkout instead of this workspace",
            },
            json: jsonOption,
          },
          async run(input, ctx) {
            const project =
              input.options.project === undefined
                ? undefined
                : (await requireProject(input.options.project)).id;
            const specialist = await requireSpecialist(input.positionals.name, {
              project,
              ctxProjectId: ctx.projectId,
              strictScope: true,
            });
            const task = input.options.task.trim();
            if (task === "" || task.length > MAX_TASK_CHARS) {
              throw new PluginCliError(
                `--task must be 1-${MAX_TASK_CHARS} characters`,
                { code: "invalid_value" },
              );
            }
            if (ctx.threadId === undefined && ctx.projectId === undefined) {
              throw new PluginCliError(
                "A handoff needs a thread or project to run in.",
                {
                  code: "no_thread",
                  hint: "Run this from inside a BB thread.",
                },
              );
            }
            const { provider, model } = input.options;
            const rawReasoningLevel = input.options["reasoning-level"];
            let reasoningLevel: string | undefined;
            if (rawReasoningLevel !== undefined) {
              const parsedLevel =
                reasoningLevelSchema.safeParse(rawReasoningLevel);
              if (!parsedLevel.success) {
                throw new PluginCliError(
                  parsedLevel.error.issues[0]?.message ??
                    "Invalid --reasoning-level",
                  { code: "invalid_value" },
                );
              }
              reasoningLevel = parsedLevel.data;
            }
            const override = {
              ...(provider === undefined ? {} : { providerId: provider }),
              ...(model === undefined ? {} : { model }),
              ...(reasoningLevel === undefined ? {} : { reasoningLevel }),
            };
            const machine =
              input.options.machine === undefined
                ? undefined
                : (await requireMachine(input.options.machine)).id;
            const threadId = await handoff({
              specialist,
              task,
              threadId: ctx.threadId ?? null,
              projectId: ctx.projectId ?? null,
              override,
              ...(machine === undefined ? {} : { machine }),
              ...(project === undefined ? {} : { project }),
            });
            const execution = resolveExecution(specialist, override);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({
                    threadId,
                    specialist: specialist.name,
                    ...execution,
                  })
                : handoffReceipt(specialist, threadId, execution),
            };
          },
        }),
        "group list": cliCommand({
          summary: "List specialist groups",
          options: { json: jsonOption },
          async run(input) {
            const groups = await readGroups();
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(groups) };
            }
            if (groups.length === 0) {
              return {
                exitCode: 0,
                stdout:
                  "No specialist groups. Add one on the Specialists page or with `bb specialists group add`.",
              };
            }
            const specialists = await readSpecialists();
            const counts = new Map<string, number>();
            for (const specialist of specialists) {
              if (specialist.groupId === null) continue;
              counts.set(
                specialist.groupId,
                (counts.get(specialist.groupId) ?? 0) + 1,
              );
            }
            return {
              exitCode: 0,
              stdout: groups
                .map((group) => {
                  const count = counts.get(group.id) ?? 0;
                  const memberText = `${count} ${count === 1 ? "specialist" : "specialists"}`;
                  const promptTag =
                    group.basePrompt === "" ? "" : ", base prompt";
                  const desc =
                    group.description === "" ? "" : `  ${group.description}`;
                  return `${group.name} (${group.id})  [${memberText}${promptTag}]${desc}`;
                })
                .join("\n"),
            };
          },
        }),
        "group show": cliCommand({
          summary: "Show one specialist group, including its base prompt and members",
          positionals: [
            {
              name: "group",
              description: "Group id or name",
              required: true,
            },
          ],
          options: { json: jsonOption },
          async run(input) {
            const group = await requireGroup(input.positionals.group);
            const members = (await readSpecialists()).filter(
              (each) => each.groupId === group.id,
            );
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ...group,
                  members: members.map((each) => ({
                    name: each.name,
                    projectId: each.projectId,
                  })),
                }),
              };
            }
            const memberNames =
              members.length === 0
                ? "none"
                : members.map((each) => `@${each.name}`).join(", ");
            return {
              exitCode: 0,
              stdout: [
                `${group.name} (${group.id})`,
                `Description: ${group.description || "(none)"}`,
                `Members: ${memberNames}`,
                "",
                group.basePrompt || "(no base prompt)",
              ].join("\n"),
            };
          },
        }),
        "group add": cliCommand({
          summary: "Create a specialist group with an optional shared base prompt",
          positionals: [
            {
              name: "name",
              description: "Display name for the group (e.g. Critics)",
              required: true,
            },
          ],
          options: {
            id: {
              type: "string",
              description:
                "Optional lowercase slug id (defaults to a slug derived from the name)",
            },
            description: {
              type: "string",
              description: "One line on what this group is for (max 300 chars)",
              default: "",
            },
            prompt: {
              type: "string",
              aliases: ["base-prompt"],
              description:
                "Shared base prompt prepended to every specialist in this group",
              default: "",
            },
            json: jsonOption,
          },
          async run(input) {
            let saved: SpecialistGroup;
            try {
              saved = await saveGroup(
                {
                  ...(input.options.id === undefined
                    ? {}
                    : { id: input.options.id.trim().toLowerCase() }),
                  name: input.positionals.name,
                  description: input.options.description,
                  basePrompt: input.options.prompt,
                },
                null,
              );
            } catch (cause) {
              const message =
                cause instanceof Error ? cause.message : String(cause);
              throw new PluginCliError(message, {
                code: /already exists/i.test(message)
                  ? "already_exists"
                  : "invalid_value",
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(saved)
                : `Created group "${saved.name}" (${saved.id})`,
            };
          },
        }),
        "group update": cliCommand({
          summary:
            "Update an existing specialist group in place (omitted fields stay as they are)",
          positionals: [
            {
              name: "group",
              description: "Group id or name",
              required: true,
            },
          ],
          options: {
            rename: {
              type: "string",
              aliases: ["name"],
              description: "New display name for the group",
            },
            description: {
              type: "string",
              description:
                'One line on what this group is for (max 300 chars; pass "" to clear)',
            },
            prompt: {
              type: "string",
              aliases: ["base-prompt"],
              description:
                "Shared base prompt prepended to every specialist in this group",
            },
            "clear-prompt": {
              type: "boolean",
              aliases: ["clear-base-prompt"],
              description: "Clear the group's shared base prompt",
            },
            json: jsonOption,
          },
          async run(input) {
            const existing = await requireGroup(input.positionals.group);
            const { rename, description, prompt } = input.options;
            const clearPrompt = input.options["clear-prompt"] === true;
            if (prompt !== undefined && clearPrompt) {
              throw new PluginCliError(
                "Cannot combine --prompt with --clear-prompt.",
                { code: "invalid_value" },
              );
            }
            if (
              rename === undefined &&
              description === undefined &&
              prompt === undefined &&
              !clearPrompt
            ) {
              throw new PluginCliError("No changes specified.", {
                code: "invalid_value",
                hint: "Pass at least one option to update (e.g. --rename, --description, --prompt, --clear-prompt).",
              });
            }
            let saved: SpecialistGroup;
            try {
              saved = await saveGroup(
                {
                  id: existing.id,
                  name: rename === undefined ? existing.name : rename,
                  description:
                    description === undefined
                      ? existing.description
                      : description,
                  basePrompt: clearPrompt
                    ? ""
                    : prompt === undefined
                      ? existing.basePrompt
                      : prompt,
                },
                existing.id,
              );
            } catch (cause) {
              const message =
                cause instanceof Error ? cause.message : String(cause);
              throw new PluginCliError(message, {
                code: /already exists/i.test(message)
                  ? "already_exists"
                  : "invalid_value",
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(saved)
                : `Updated group "${saved.name}" (${saved.id})`,
            };
          },
        }),
        "group remove": cliCommand({
          summary: "Remove a specialist group (member specialists are ungrouped, never deleted)",
          positionals: [
            {
              name: "group",
              description: "Group id or name",
              required: true,
            },
          ],
          options: { json: jsonOption },
          async run(input) {
            const existing = await requireGroup(input.positionals.group);
            const result = await removeGroup(existing.id);
            const ungroupedSuffix =
              result.ungroupedCount === 0
                ? ""
                : ` (ungrouped ${result.ungroupedCount} ${result.ungroupedCount === 1 ? "specialist" : "specialists"})`;
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({
                    removed: result.removed,
                    id: existing.id,
                    name: existing.name,
                    ungroupedCount: result.ungroupedCount,
                  })
                : `Removed group "${existing.name}" (${existing.id})${ungroupedSuffix}`,
            };
          },
        }),
      },
    }),
  );
}
