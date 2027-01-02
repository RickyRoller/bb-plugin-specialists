import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, {
  composeSpecialistPrompt,
  type Specialist,
  type SpecialistGroup,
} from "./server";

async function setup() {
  const spawns: Array<Record<string, unknown>> = [];
  let seq = 0;
  const host = createFakePluginHost({
    pluginId: "specialists",
    sdk: {
      projects: {
        list: async () =>
          [
            { id: "proj_alpha", name: "Alpha" },
            { id: "proj_beta", name: "Beta" },
          ] as any,
      },
      hosts: {
        list: async () => [{ id: "host-local", name: "Local" }] as any,
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          ({
            id: threadId,
            projectId: "proj_alpha",
            environmentId: "env_alpha",
            title: "Parent thread",
            parentThreadId: null,
            archivedAt: null,
            status: "idle",
          }) as any,
        list: async () => [],
        spawn: async (args: Record<string, unknown>) => {
          spawns.push(args);
          seq += 1;
          return { id: `thr_worker_${seq}` } as any;
        },
        update: async () => ({}) as any,
        experimental_listPluginMetadata: async () => ({ threads: [] }) as any,
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
  });
  await plugin(host.bb);
  const { behavior } = host.harness;
  const listSpecialists = async () =>
    (
      (await behavior.callRpc("specialists_list", null)) as {
        specialists: Specialist[];
      }
    ).specialists;
  const listGroups = async () =>
    (
      (await behavior.callRpc("groups_list", null)) as {
        groups: SpecialistGroup[];
      }
    ).groups;
  const cli = (...argv: string[]) =>
    behavior.runCli(argv, { projectId: "proj_alpha", threadId: "thr_parent" });
  return { host, behavior, spawns, listSpecialists, listGroups, cli };
}

test("composeSpecialistPrompt prepends non-empty group basePrompt with consistent delimiter", () => {
  assert.equal(
    composeSpecialistPrompt({ prompt: "Check lighting." }, null),
    "Check lighting.",
  );
  assert.equal(
    composeSpecialistPrompt({ prompt: "Check lighting." }, { basePrompt: "   " }),
    "Check lighting.",
  );
  assert.equal(
    composeSpecialistPrompt(
      { prompt: "Check lighting." },
      { basePrompt: "Shared Critic Protocol (STRICT)" },
    ),
    "Shared Critic Protocol (STRICT)\n\n---\n\nCheck lighting.",
  );
});

test("group CLI CRUD, cross-scope assignment, filtering, and effective-prompt inspection", async () => {
  const { host, listSpecialists, listGroups, cli } = await setup();
  try {
    // Create group
    const created = await cli(
      "group",
      "add",
      "Critics",
      "--description",
      "Read-only domain critics",
      "--prompt",
      "Shared Critic Protocol v1",
      "--json",
    );
    assert.equal(created.exitCode, 0, created.stderr);
    assert.deepEqual(JSON.parse(created.stdout), {
      id: "critics",
      name: "Critics",
      description: "Read-only domain critics",
      basePrompt: "Shared Critic Protocol v1",
    });

    // Reject duplicate group name (case-insensitive)
    const dup = await cli("group", "add", "critics");
    assert.equal(dup.exitCode, 1);
    assert.match(dup.stderr, /already exists/i);

    // Assign both a global specialist and a project-scoped specialist to the same group
    const addGlobal = await cli(
      "add",
      "art-director",
      "--description",
      "Visual critic",
      "--prompt",
      "Critique composition and lighting.",
      "--group",
      "Critics",
    );
    assert.equal(addGlobal.exitCode, 0, addGlobal.stderr);
    assert.match(addGlobal.stdout, /group Critics/);

    const addScoped = await cli(
      "add",
      "combat-critic",
      "--project",
      "proj_alpha",
      "--prompt",
      "Critique combat feel.",
    );
    assert.equal(addScoped.exitCode, 0, addScoped.stderr);

    const assigned = await cli(
      "update",
      "combat-critic",
      "--group",
      "critics",
      "--json",
    );
    assert.equal(assigned.exitCode, 0, assigned.stderr);
    assert.equal(JSON.parse(assigned.stdout).groupId, "critics");

    // Ungrouped specialist for contrast
    await cli("add", "engineer", "--prompt", "Implement features.");

    // list --json includes groupId; --group filters members
    const listedAll = await cli("list", "--all", "--json");
    assert.equal(listedAll.exitCode, 0, listedAll.stderr);
    const parsedAll = JSON.parse(listedAll.stdout) as Specialist[];
    assert.equal(parsedAll.length, 3);
    assert.equal(
      parsedAll.find((s) => s.name === "art-director")?.groupId,
      "critics",
    );
    assert.equal(
      parsedAll.find((s) => s.name === "combat-critic")?.groupId,
      "critics",
    );
    assert.equal(
      parsedAll.find((s) => s.name === "engineer")?.groupId,
      null,
    );

    const listedGroup = await cli("list", "--all", "--group", "Critics", "--json");
    assert.equal(listedGroup.exitCode, 0, listedGroup.stderr);
    assert.deepEqual(
      (JSON.parse(listedGroup.stdout) as Specialist[]).map((s) => s.name),
      ["art-director", "combat-critic"],
    );

    // group list & group show
    const groupList = await cli("group", "list");
    assert.equal(groupList.exitCode, 0, groupList.stderr);
    assert.match(groupList.stdout, /Critics \(critics\)/);
    assert.match(groupList.stdout, /2 specialists, base prompt/);

    const groupShow = await cli("group", "show", "Critics");
    assert.equal(groupShow.exitCode, 0, groupShow.stderr);
    assert.match(groupShow.stdout, /@art-director, @combat-critic/);
    assert.match(groupShow.stdout, /Shared Critic Protocol v1/);

    // show --effective-prompt returns composed prompt
    const showEffective = await cli("show", "art-director", "--effective-prompt");
    assert.equal(showEffective.exitCode, 0, showEffective.stderr);
    assert.match(showEffective.stdout, /Group: Critics \(critics\)/);
    assert.match(
      showEffective.stdout,
      /Shared Critic Protocol v1\n\n---\n\nCritique composition and lighting\./,
    );

    const showEffectiveJson = await cli(
      "show",
      "art-director",
      "--effective-prompt",
      "--json",
    );
    assert.equal(showEffectiveJson.exitCode, 0, showEffectiveJson.stderr);
    assert.equal(
      JSON.parse(showEffectiveJson.stdout).effectivePrompt,
      "Shared Critic Protocol v1\n\n---\n\nCritique composition and lighting.",
    );

    // --clear-group unassigns a single specialist
    const cleared = await cli("update", "combat-critic", "--clear-group", "--json");
    assert.equal(cleared.exitCode, 0, cleared.stderr);
    assert.equal(JSON.parse(cleared.stdout).groupId, null);

    // Re-assign combat-critic, then delete group -> members are ungrouped, never deleted
    await cli("update", "combat-critic", "--group", "critics");
    const removed = await cli("group", "remove", "Critics", "--json");
    assert.equal(removed.exitCode, 0, removed.stderr);
    assert.deepEqual(JSON.parse(removed.stdout), {
      removed: true,
      id: "critics",
      name: "Critics",
      ungroupedCount: 2,
    });
    assert.deepEqual(await listGroups(), []);
    const remaining = await listSpecialists();
    assert.equal(remaining.length, 3);
    assert.ok(remaining.every((s) => s.groupId === null));
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("handoffs compose group basePrompt dynamically across tool, CLI, and RPCs", async () => {
  const { host, behavior, spawns, cli } = await setup();
  try {
    await cli(
      "group",
      "add",
      "Critics",
      "--prompt",
      "RULE 1: Read-only. Use imageView.",
    );
    await cli(
      "add",
      "art-director",
      "--prompt",
      "Evaluate composition and lighting.",
      "--group",
      "Critics",
    );

    // 1. specialist_handoff tool
    await behavior.callAgentTool(
      "specialist_handoff",
      { specialist: "art-director", task: "Review shot 1" },
      { threadId: "thr_parent", projectId: "proj_alpha" },
    );
    assert.equal(spawns.length, 1);
    assert.match(
      String(spawns[0]!.prompt),
      /^RULE 1: Read-only\. Use imageView\.\n\n---\n\nEvaluate composition and lighting\.\n\n---\n\n/,
    );
    assert.equal(
      (spawns[0]!.pluginMetadata as Record<string, unknown>).specialistGroupId,
      "critics",
    );

    // 2. Update the group's basePrompt -> takes effect immediately on next handoff
    const updated = await cli(
      "group",
      "update",
      "Critics",
      "--prompt",
      "RULE 1: Read-only.\nRULE 5: Never pipe magick to base64.",
    );
    assert.equal(updated.exitCode, 0, updated.stderr);

    // 3. specialists_handoff RPC (used by bb-plugin-sages)
    await behavior.callRpc("specialists_handoff", {
      specialist: "art-director",
      task: "Review shot 2",
      projectId: "proj_alpha",
      environmentId: "env_alpha",
      requestedBy: "The sage Art",
    });
    assert.equal(spawns.length, 2);
    assert.match(
      String(spawns[1]!.prompt),
      /^RULE 1: Read-only\.\nRULE 5: Never pipe magick to base64\.\n\n---\n\nEvaluate composition and lighting\.\n\n---\n\n/,
    );

    // 4. specialists_handoff_keyed RPC
    const keyed = (await behavior.callRpc("specialists_handoff_keyed", {
      specialist: "art-director",
      task: "Review shot 3",
      projectId: "proj_alpha",
      environmentId: "env_alpha",
      requestedBy: "Envoy",
      parentThreadId: "thr_parent",
      handoffKey: "key-1",
      relaunchUncertain: false,
    })) as { status: string };
    assert.equal(keyed.status, "started");
    assert.equal(spawns.length, 3);
    assert.match(
      String(spawns[2]!.prompt),
      /^RULE 1: Read-only\.\nRULE 5: Never pipe magick to base64\.\n\n---\n\nEvaluate composition and lighting\.\n\n---\n\n/,
    );

    // 5. CLI handoff after removing group -> falls back to specialist's own prompt
    await cli("group", "remove", "Critics");
    const cliHandoff = await cli("handoff", "art-director", "--task", "Review shot 4");
    assert.equal(cliHandoff.exitCode, 0, cliHandoff.stderr);
    assert.equal(spawns.length, 4);
    assert.match(
      String(spawns[3]!.prompt),
      /^Evaluate composition and lighting\.\n\n---\n\n/,
    );
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
