import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

// Levels outside the old low/medium/high/xhigh/max enum, as a provider such
// as codex/gpt-6.3-astra advertises them.
const PROVIDER_LEVELS = ["persistent", "ultra"];
const BLANK_LEVELS = ["", "   "];
const cliContext = { threadId: "parent-1", projectId: "project-1" };

/** An RPC input rejection whose only complaint is the reasoning level. */
const reasoningLevelRejection = (error: unknown) => {
  const { code, issues } = error as {
    code?: string;
    issues?: { path?: unknown[] }[];
  };
  assert.equal(code, "invalid_input");
  assert.deepEqual(
    issues?.map((issue) => issue.path?.at(-1)),
    ["reasoningLevel"],
  );
  return true;
};

async function setup() {
  const host = createFakePluginHost({
    pluginId: "specialists",
    sdk: {
      hosts: { list: async () => [] as any },
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "project-1",
            environmentId: "env-1",
          }),
        spawn: async () =>
          makeThreadResponse({ id: "worker-1", projectId: "project-1" }),
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
  });
  await plugin(host.bb);
  const { behavior } = host.harness;
  const save = (reasoningLevel: string | null, name = "reviewer") =>
    behavior.callRpc("specialists_save", {
      specialist: {
        name,
        description: "",
        prompt: "Review",
        providerId: "codex",
        model: "gpt-6.3-astra",
        reasoningLevel,
      },
      replaces: name,
    }) as Promise<{ reasoningLevel: string | null }>;
  const list = async () =>
    (
      (await behavior.callRpc("specialists_list", null)) as {
        specialists: { name: string; reasoningLevel: string | null }[];
      }
    ).specialists;
  const cli = (...argv: string[]) => behavior.runCli(argv, cliContext);
  const tool = async (input: Record<string, unknown>) => {
    try {
      const result = await behavior.callAgentTool(
        "specialist_handoff",
        { specialist: "reviewer", task: "Review it", ...input },
        cliContext,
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
  return { host, save, list, cli, tool, spawns };
}

test("specialists_save stores provider-specific reasoning levels, trimmed", async () => {
  const { host, save, list } = await setup();
  try {
    for (const level of PROVIDER_LEVELS) {
      assert.equal((await save(level)).reasoningLevel, level);
      assert.deepEqual(await list(), [
        {
          name: "reviewer",
          description: "",
          prompt: "Review",
          providerId: "codex",
          model: "gpt-6.3-astra",
          reasoningLevel: level,
          permissionMode: "full",
          hostId: null,
          projectId: null,
        },
      ]);
    }
    assert.equal((await save("  ultra\n")).reasoningLevel, "ultra");
    assert.equal((await list())[0]!.reasoningLevel, "ultra");
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("specialists_save rejects blank and oversized reasoning levels", async () => {
  const { host, save, list } = await setup();
  try {
    await save("persistent");
    for (const level of [...BLANK_LEVELS, "x".repeat(65)]) {
      await assert.rejects(save(level), reasoningLevelRejection);
    }
    assert.equal((await save("x".repeat(64))).reasoningLevel, "x".repeat(64));
    await save("persistent");
    // A rejected save leaves the stored specialist as it was.
    await assert.rejects(save(""), reasoningLevelRejection);
    assert.equal((await list())[0]!.reasoningLevel, "persistent");
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("`bb specialists add` accepts provider-specific reasoning levels and rejects blank ones", async () => {
  const { host, list, cli } = await setup();
  try {
    const add = (...reasoning: string[]) =>
      cli(
        "add",
        "reviewer",
        "--prompt",
        "Review",
        "--provider",
        "codex",
        "--model",
        "gpt-6.3-astra",
        ...reasoning,
      );
    for (const [flag, level] of [
      ["--reasoning-level", "persistent"],
      ["--effort", "ultra"],
      ["--reasoning", "  persistent  "],
    ] as const) {
      const added = await add(flag, level, "--json");
      assert.equal(added.exitCode, 0, added.stderr);
      assert.equal(JSON.parse(added.stdout).reasoningLevel, level.trim());
      assert.equal((await list())[0]!.reasoningLevel, level.trim());
    }
    const plain = await add("--reasoning-level", "ultra");
    assert.equal(plain.stdout, "Saved @reviewer [codex/gpt-6.3-astra (ultra)]");
    const shown = await cli("show", "reviewer");
    assert.match(shown.stdout, /^Model: codex\/gpt-6\.3-astra \(ultra\)$/m);

    for (const level of BLANK_LEVELS) {
      const rejected = await add("--reasoning-level", level);
      assert.equal(rejected.exitCode, 1, JSON.stringify(level));
      assert.notEqual(rejected.stderr, "");
    }
    assert.equal((await list())[0]!.reasoningLevel, "ultra");
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("`bb specialists handoff` spawns with a provider-specific reasoning level and rejects blank ones", async () => {
  const { host, save, cli, spawns } = await setup();
  try {
    await save("high");
    const handoff = (...reasoning: string[]) =>
      cli("handoff", "reviewer", "--task", "Review it", ...reasoning, "--json");
    for (const [flag, level] of [
      ["--reasoning-level", "persistent"],
      ["--effort", "ultra"],
      ["--reasoning", " ultra "],
    ] as const) {
      const result = await handoff(flag, level);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).reasoningLevel, level.trim());
      const spawn = spawns().at(-1)!;
      assert.equal(spawn.reasoningLevel, level.trim());
      assert.equal(spawn.executionInputSources.reasoningLevel, "explicit");
    }
    assert.equal(spawns().length, 3);

    for (const level of BLANK_LEVELS) {
      const rejected = await handoff("--reasoning-level", level);
      assert.equal(rejected.exitCode, 1, JSON.stringify(level));
      assert.notEqual(rejected.stderr, "");
    }
    assert.equal(spawns().length, 3);

    // Without the flag, the specialist's saved level still applies.
    assert.equal((await handoff()).exitCode, 0);
    assert.equal(spawns().at(-1)!.reasoningLevel, "high");
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("specialist_handoff spawns with a provider-specific reasoning level and rejects blank ones", async () => {
  const { host, save, tool, spawns } = await setup();
  try {
    await save("persistent");
    // The saved provider-specific level is what the thread runs on.
    assert.equal((await tool({})).isError, false);
    assert.equal(spawns().at(-1)!.reasoningLevel, "persistent");

    for (const level of ["ultra", "  ultra  "]) {
      const result = await tool({ reasoningLevel: level });
      assert.equal(result.isError, false, result.text);
      assert.match(result.text, /ultra/);
      const spawn = spawns().at(-1)!;
      assert.equal(spawn.reasoningLevel, "ultra");
      assert.equal(spawn.executionInputSources.reasoningLevel, "explicit");
      assert.equal(spawn.providerId, "codex");
      assert.equal(spawn.model, "gpt-6.3-astra");
    }
    assert.equal(spawns().length, 3);

    for (const level of BLANK_LEVELS) {
      const rejected = await tool({ reasoningLevel: level });
      assert.equal(rejected.isError, true, JSON.stringify(level));
      assert.match(rejected.text, /reasoningLevel/);
    }
    assert.equal(spawns().length, 3);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("specialists_handoff takes a provider-specific reasoning level override and rejects blank ones", async () => {
  const { host, save, spawns } = await setup();
  try {
    await save(null);
    const handoff = (reasoningLevel: string) =>
      host.harness.behavior.callRpc("specialists_handoff", {
        specialist: "reviewer",
        task: "Review it",
        projectId: "project-1",
        environmentId: null,
        requestedBy: "Test",
        override: { reasoningLevel },
      });
    for (const level of PROVIDER_LEVELS) {
      await handoff(level);
      assert.equal(spawns().at(-1)!.reasoningLevel, level);
    }
    for (const level of BLANK_LEVELS) {
      await assert.rejects(handoff(level), reasoningLevelRejection);
    }
    assert.equal(spawns().length, 2);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
