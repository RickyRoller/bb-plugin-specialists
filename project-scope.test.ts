import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

const projects = [
  { id: "proj_alpha", name: "Alpha", kind: "project" },
  { id: "proj_beta", name: "Beta", kind: "project" },
];

async function setup() {
  const host = createFakePluginHost({
    pluginId: "specialists",
    sdk: {
      projects: { list: async () => projects as any },
      hosts: { list: async () => [] as any },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_alpha",
            environmentId: "env-alpha",
          }),
        spawn: async (args) =>
          makeThreadResponse({ id: "worker-1", projectId: args.projectId }),
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
  });
  await plugin(host.bb);
  return { host };
}

test("enforces uniqueness between global and projects while allowing same name across different projects", async () => {
  const { host } = await setup();
  try {
    // Global reviewer
    await host.harness.behavior.callRpc("specialists_save", {
      specialist: {
        name: "reviewer",
        description: "Global reviewer",
        prompt: "Review globally",
        providerId: null,
        model: null,
        reasoningLevel: null,
        projectId: null,
      },
      replaces: null,
    });

    // Project specialist cannot clash with global
    await assert.rejects(
      () =>
        host.harness.behavior.callRpc("specialists_save", {
          specialist: {
            name: "reviewer",
            description: "Alpha reviewer",
            prompt: "Review Alpha",
            providerId: null,
            model: null,
            reasoningLevel: null,
            projectId: "proj_alpha",
          },
          replaces: null,
        }),
      /global specialist named "reviewer" already exists/i,
    );

    // Same name in two different projects is allowed
    await host.harness.behavior.callRpc("specialists_save", {
      specialist: {
        name: "designer",
        description: "Alpha designer",
        prompt: "Design Alpha",
        providerId: null,
        model: null,
        reasoningLevel: null,
        projectId: "proj_alpha",
      },
      replaces: null,
    });
    await host.harness.behavior.callRpc("specialists_save", {
      specialist: {
        name: "designer",
        description: "Beta designer",
        prompt: "Design Beta",
        providerId: null,
        model: null,
        reasoningLevel: null,
        projectId: "proj_beta",
      },
      replaces: null,
    });

    // Global specialist cannot clash with existing project-scoped specialist
    await assert.rejects(
      () =>
        host.harness.behavior.callRpc("specialists_save", {
          specialist: {
            name: "designer",
            description: "Global designer",
            prompt: "Design globally",
            providerId: null,
            model: null,
            reasoningLevel: null,
            projectId: null,
          },
          replaces: null,
        }),
      /project-scoped specialist named "designer" already exists/i,
    );

    // Duplicate in the same project is rejected
    await assert.rejects(
      () =>
        host.harness.behavior.callRpc("specialists_save", {
          specialist: {
            name: "designer",
            description: "Duplicate Alpha designer",
            prompt: "Design Alpha 2",
            providerId: null,
            model: null,
            reasoningLevel: null,
            projectId: "proj_alpha",
          },
          replaces: null,
        }),
      /already exists in this project/i,
    );

    // Editing one project's designer does not overwrite the other
    await host.harness.behavior.callRpc("specialists_save", {
      specialist: {
        name: "designer",
        description: "Alpha designer v2",
        prompt: "Design Alpha v2",
        providerId: null,
        model: null,
        reasoningLevel: null,
        projectId: "proj_alpha",
      },
      replaces: { name: "designer", projectId: "proj_alpha" },
    });

    const { specialists } = (await host.harness.behavior.callRpc(
      "specialists_list",
      null,
    )) as { specialists: Array<{ name: string; projectId: string | null; description: string }> };
    assert.equal(specialists.length, 3);
    assert.equal(
      specialists.find((s) => s.name === "designer" && s.projectId === "proj_alpha")
        ?.description,
      "Alpha designer v2",
    );
    assert.equal(
      specialists.find((s) => s.name === "designer" && s.projectId === "proj_beta")
        ?.description,
      "Beta designer",
    );
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("mention provider filters by projectId and resolves scoped item ids", async () => {
  const { host } = await setup();
  try {
    await host.harness.behavior.runCli([
      "add",
      "reviewer",
      "--description",
      "Global reviewer",
      "--prompt",
      "Review globally",
    ]);
    await host.harness.behavior.runCli([
      "add",
      "designer",
      "--project",
      "Alpha",
      "--description",
      "Alpha designer",
      "--prompt",
      "Design Alpha",
    ]);
    await host.harness.behavior.runCli([
      "add",
      "designer",
      "--project",
      "Beta",
      "--description",
      "Beta designer",
      "--prompt",
      "Design Beta",
    ]);

    const provider = host.harness.registrations.mentionProviders.find(
      (p) => p.id === "specialist",
    )!;

    const alphaResults = await provider.search({
      trigger: "!",
      query: "",
      projectId: "proj_alpha",
      threadId: null,
    });
    assert.deepEqual(
      alphaResults.map((r) => ({ id: r.id, title: r.title, subtitle: r.subtitle })),
      [
        { id: "reviewer", title: "reviewer", subtitle: "Global reviewer" },
        {
          id: "proj_alpha/designer",
          title: "designer",
          subtitle: "Alpha designer",
        },
      ],
    );

    const betaResults = await provider.search({
      trigger: "@",
      query: "design",
      projectId: "proj_beta",
      threadId: null,
    });
    assert.deepEqual(
      betaResults.map((r) => ({ id: r.id, title: r.title, subtitle: r.subtitle })),
      [
        {
          id: "proj_beta/designer",
          title: "designer",
          subtitle: "Beta designer",
        },
      ],
    );

    const noProjectResults = await provider.search({
      trigger: "@",
      query: "",
      projectId: null,
      threadId: null,
    });
    assert.deepEqual(
      noProjectResults.map((r) => r.id),
      ["reviewer"],
    );

    const resolvedBeta = await provider.resolve("proj_beta/designer");
    assert.match(resolvedBeta.context, /Beta designer/);
    const resolvedAlpha = await provider.resolve("proj_alpha/designer");
    assert.match(resolvedAlpha.context, /Alpha designer/);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("handoffs resolve project-scoped specialists in their project and reject them elsewhere", async () => {
  const { host } = await setup();
  try {
    await host.harness.behavior.runCli([
      "add",
      "designer",
      "--project",
      "Alpha",
      "--prompt",
      "Design Alpha",
    ]);
    await host.harness.behavior.runCli([
      "add",
      "designer",
      "--project",
      "Beta",
      "--prompt",
      "Design Beta",
    ]);
    await host.harness.behavior.runCli([
      "add",
      "alpha-only",
      "--project",
      "Alpha",
      "--prompt",
      "Alpha only prompt",
    ]);

    // In Alpha, designer resolves to Alpha's designer
    const alphaRes = await host.harness.behavior.callAgentTool(
      "specialist_handoff",
      { specialist: "designer", task: "Do Alpha work" },
      { threadId: "parent-1", projectId: "proj_alpha" },
    );
    assert.equal(typeof alphaRes, "string");
    const spawn1 = host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as any;
    assert.match(spawn1.prompt, /Design Alpha/);

    // Cross-project handoff to Beta resolves Beta's designer
    const crossRes = await host.harness.behavior.callAgentTool(
      "specialist_handoff",
      { specialist: "designer", task: "Do Beta work", project: "Beta" },
      { threadId: "parent-1", projectId: "proj_alpha" },
    );
    assert.equal(typeof crossRes, "string");
    const spawn2 = host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as any;
    assert.equal(spawn2.projectId, "proj_beta");
    assert.match(spawn2.prompt, /Design Beta/);

    // alpha-only is not available in Beta
    const missingRes = (await host.harness.behavior.callAgentTool(
      "specialist_handoff",
      { specialist: "alpha-only", task: "Try in Beta", project: "Beta" },
      { threadId: "parent-1", projectId: "proj_alpha" },
    )) as any;
    assert.equal(missingRes.isError, true);
    assert.match(missingRes.content[0].text, /No specialist named "alpha-only"/);

    // RPC specialists_handoff uses its projectId
    await host.harness.behavior.callRpc("specialists_handoff", {
      specialist: "designer",
      task: "RPC Beta work",
      projectId: "proj_beta",
      environmentId: null,
      requestedBy: "Test",
    });
    const spawn3 = host.harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as any;
    assert.match(spawn3.prompt, /Design Beta/);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("CLI list, show, update, and remove respect project scopes", async () => {
  const { host } = await setup();
  try {
    await host.harness.behavior.runCli([
      "add",
      "reviewer",
      "--prompt",
      "Global review",
    ]);
    await host.harness.behavior.runCli([
      "add",
      "designer",
      "--project",
      "Alpha",
      "--prompt",
      "Alpha design",
    ]);
    await host.harness.behavior.runCli([
      "add",
      "designer",
      "--project",
      "Beta",
      "--prompt",
      "Beta design",
    ]);

    // list --global
    const globalList = await host.harness.behavior.runCli([
      "list",
      "--global",
      "--json",
    ]);
    assert.equal(globalList.exitCode, 0, globalList.stderr);
    assert.deepEqual(
      JSON.parse(globalList.stdout).map((s: any) => s.name),
      ["reviewer"],
    );

    // list --project Alpha
    const alphaList = await host.harness.behavior.runCli([
      "list",
      "--project",
      "Alpha",
      "--json",
    ]);
    assert.deepEqual(
      JSON.parse(alphaList.stdout).map((s: any) => [s.name, s.projectId]),
      [["designer", "proj_alpha"]],
    );

    // list inside Alpha context shows global + Alpha
    const ctxList = await host.harness.behavior.runCli(["list", "--json"], {
      projectId: "proj_alpha",
    });
    assert.deepEqual(
      JSON.parse(ctxList.stdout).map((s: any) => [s.name, s.projectId]),
      [
        ["reviewer", null],
        ["designer", "proj_alpha"],
      ],
    );

    // Ambiguous show without --project or project context fails cleanly
    const ambiguousShow = await host.harness.behavior.runCli([
      "show",
      "designer",
    ]);
    assert.equal(ambiguousShow.exitCode, 1);
    assert.match(
      ambiguousShow.stderr,
      /Multiple projects have a specialist named "designer"/,
    );

    // Disambiguated with --project
    const showBeta = await host.harness.behavior.runCli([
      "show",
      "designer",
      "--project",
      "Beta",
    ]);
    assert.equal(showBeta.exitCode, 0, showBeta.stderr);
    assert.match(showBeta.stdout, /Scope: Beta/);
    assert.match(showBeta.stdout, /Beta design/);

    // Update Beta's designer using --scope
    const updated = await host.harness.behavior.runCli([
      "update",
      "designer",
      "--scope",
      "Beta",
      "--prompt",
      "Beta design v2",
      "--json",
    ]);
    assert.equal(updated.exitCode, 0, updated.stderr);
    assert.equal(JSON.parse(updated.stdout).prompt, "Beta design v2");
    assert.equal(JSON.parse(updated.stdout).projectId, "proj_beta");

    // Remove Alpha's designer only
    const removed = await host.harness.behavior.runCli([
      "remove",
      "designer",
      "--project",
      "Alpha",
    ]);
    assert.equal(removed.exitCode, 0, removed.stderr);

    // Now Beta's designer can be promoted to global with --clear-project
    const promoted = await host.harness.behavior.runCli([
      "update",
      "designer",
      "--clear-project",
      "--json",
    ]);
    assert.equal(promoted.exitCode, 0, promoted.stderr);
    assert.equal(JSON.parse(promoted.stdout).projectId, null);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
