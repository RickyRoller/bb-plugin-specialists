import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

const projects = [
  { id: "proj_personal", name: "Personal", kind: "personal" },
  { id: "proj_wallet", name: "wallet-base", kind: "project" },
  { id: "proj_backend", name: "backend-base", kind: "project" },
  { id: "proj_dup_a", name: "Twin", kind: "project" },
  { id: "proj_dup_b", name: "twin", kind: "project" },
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
            projectId: "proj_personal",
            environmentId: "env-personal",
          }),
        spawn: async (args) =>
          makeThreadResponse({ id: "worker-1", projectId: args.projectId }),
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
  });
  await plugin(host.bb);
  await host.harness.behavior.callRpc("specialists_save", {
    specialist: {
      name: "reviewer",
      description: "",
      prompt: "Review",
      providerId: null,
      model: null,
      reasoningLevel: null,
    },
    replaces: null,
  });
  const tool = async (input: Record<string, unknown>) => {
    try {
      const result = await host.harness.behavior.callAgentTool(
        "specialist_handoff",
        { specialist: "reviewer", task: "Review it", ...input },
        { threadId: "parent-1", projectId: "proj_personal" },
      );
      return typeof result === "string"
        ? { text: result, isError: false }
        : {
            text: (result as any).content[0].text as string,
            isError: (result as any).isError === true,
          };
    } catch (error) {
      return { text: (error as Error).message, isError: true };
    }
  };
  const spawns = () =>
    host.harness.inspection.sdk
      .callsTo("threads.spawn")
      .map((call) => call[0] as any);
  return { host, tool, spawns };
}

test("a project by name or id spawns in that project's default workspace, under the caller", async () => {
  const { host, tool, spawns } = await setup();
  try {
    for (const project of ["WALLET-base", "proj_wallet"]) {
      const result = await tool({ project });
      assert.equal(result.isError, false, result.text);
      const spawn = spawns().at(-1)!;
      assert.equal(spawn.projectId, "proj_wallet");
      assert.deepEqual(spawn.environment, { type: "project-default" });
      assert.equal(spawn.parentThreadId, "parent-1");
      assert.doesNotMatch(spawn.prompt, /You share its workspace/);
      assert.match(spawn.prompt, /project "wallet-base"'s base checkout/);
      assert.match(spawn.prompt, /do not see the requester's uncommitted changes/);
    }
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("the caller's own project keeps sharing its workspace", async () => {
  const { host, tool, spawns } = await setup();
  try {
    assert.equal((await tool({ project: "personal" })).isError, false);
    const spawn = spawns().at(-1)!;
    assert.equal(spawn.projectId, "proj_personal");
    assert.deepEqual(spawn.environment, {
      type: "reuse",
      environmentId: "env-personal",
    });
    assert.match(spawn.prompt, /You share its workspace/);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("an unknown or ambiguous project fails without spawning", async () => {
  const { host, tool, spawns } = await setup();
  try {
    const unknown = await tool({ project: "nowhere" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /No project "nowhere"\. Available: .*wallet-base \(proj_wallet\)/);
    const ambiguous = await tool({ project: "TWIN" });
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.text, /More than one project is named "TWIN"/);
    assert.equal(spawns().length, 0);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("a project cannot be combined with a follow-up thread", async () => {
  const { host, tool, spawns } = await setup();
  try {
    const result = await tool({ project: "wallet-base", thread: "worker-9" });
    assert.equal(result.isError, true);
    assert.match(result.text, /Omit model, provider, reasoningLevel, machine and project/);
    assert.equal(spawns().length, 0);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
