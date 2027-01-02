import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { type Specialist } from "./server";

async function setup() {
  const host = createFakePluginHost({
    pluginId: "specialists",
    sdk: {
      hosts: {
        list: async () =>
          [
            { id: "host-local", name: "Local" },
            { id: "host-studio", name: "Studio" },
          ] as any,
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
  });
  await plugin(host.bb);
  const { behavior } = host.harness;
  const list = async () =>
    (
      (await behavior.callRpc("specialists_list", null)) as {
        specialists: Specialist[];
      }
    ).specialists;
  const cli = (...argv: string[]) => behavior.runCli(argv, {});
  return { host, list, cli };
}

test("`bb specialists update` updates fields in place while preserving omitted fields and order", async () => {
  const { host, list, cli } = await setup();
  try {
    assert.equal(
      (
        await cli(
          "add",
          "reviewer",
          "--description",
          "Reviews diffs",
          "--prompt",
          "Check bugs",
          "--provider",
          "claude-code",
          "--model",
          "claude-opus-5-5",
          "--reasoning-level",
          "high",
          "--permission-mode",
          "accept-edits",
          "--machine",
          "Studio",
        )
      ).exitCode,
      0,
    );
    assert.equal(
      (await cli("add", "planner", "--prompt", "Plan work")).exitCode,
      0,
    );

    const updated = await cli(
      "update",
      "@reviewer",
      "--description",
      "Reviews PRs and diffs",
      "--permission-mode",
      "auto",
      "--json",
    );
    assert.equal(updated.exitCode, 0, updated.stderr);
    assert.deepEqual(JSON.parse(updated.stdout), {
      name: "reviewer",
      description: "Reviews PRs and diffs",
      prompt: "Check bugs",
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      permissionMode: "auto",
      hostId: "host-studio",
      projectId: null,
      groupId: null,
    });

    const all = await list();
    assert.deepEqual(
      all.map((each) => each.name),
      ["reviewer", "planner"],
    );
    assert.equal(all[0]!.description, "Reviews PRs and diffs");
    assert.equal(all[0]!.prompt, "Check bugs");
    assert.equal(all[0]!.permissionMode, "auto");
    assert.equal(all[0]!.hostId, "host-studio");

    const plain = await cli("update", "reviewer", "--prompt", "Check edge cases");
    assert.equal(plain.exitCode, 0, plain.stderr);
    assert.equal(
      plain.stdout,
      "Updated @reviewer [claude-code/claude-opus-5-5 (high), on Studio]",
    );
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("`bb specialists update` supports renaming and rejects clashing names", async () => {
  const { host, list, cli } = await setup();
  try {
    await cli("add", "reviewer", "--prompt", "Review code");
    await cli("add", "planner", "--prompt", "Plan tasks");

    const clash = await cli("update", "reviewer", "--rename", "planner");
    assert.equal(clash.exitCode, 1);
    assert.match(clash.stderr, /already exists/);
    assert.deepEqual(
      (await list()).map((each) => each.name),
      ["reviewer", "planner"],
    );

    const renamed = await cli("update", "reviewer", "--rename", "@Code-Review");
    assert.equal(renamed.exitCode, 0, renamed.stderr);
    assert.equal(
      renamed.stdout,
      "Updated @reviewer -> @code-review [project default]",
    );
    assert.deepEqual(
      (await list()).map((each) => each.name),
      ["code-review", "planner"],
    );

    const aliased = await cli("update", "code-review", "--name", "auditor");
    assert.equal(aliased.exitCode, 0, aliased.stderr);
    assert.deepEqual(
      (await list()).map((each) => each.name),
      ["auditor", "planner"],
    );
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("`bb specialists update` handles provider switches and --clear-* flags", async () => {
  const { host, list, cli } = await setup();
  try {
    await cli(
      "add",
      "reviewer",
      "--prompt",
      "Review",
      "--provider",
      "claude-code",
      "--model",
      "claude-opus-5-5",
      "--reasoning-level",
      "high",
      "--machine",
      "Studio",
    );

    // Switching provider without --model clears the old provider's model.
    const switched = await cli("update", "reviewer", "--provider", "codex", "--json");
    assert.equal(switched.exitCode, 0, switched.stderr);
    assert.equal(JSON.parse(switched.stdout).providerId, "codex");
    assert.equal(JSON.parse(switched.stdout).model, null);
    assert.equal(JSON.parse(switched.stdout).reasoningLevel, "high");

    // Switching provider with --model sets both, and updates machine by name.
    const withModel = await cli(
      "update",
      "reviewer",
      "--provider",
      "antigravity",
      "--model",
      "gemini-4-carbon",
      "--effort",
      "medium",
      "--machine",
      "Local",
      "--json",
    );
    assert.equal(withModel.exitCode, 0, withModel.stderr);
    assert.deepEqual(JSON.parse(withModel.stdout), {
      name: "reviewer",
      description: "",
      prompt: "Review",
      providerId: "antigravity",
      model: "gemini-4-carbon",
      reasoningLevel: "medium",
      permissionMode: "full",
      hostId: "host-local",
      projectId: null,
      groupId: null,
    });

    // Clear all optional fields back to defaults.
    const cleared = await cli(
      "update",
      "reviewer",
      "--clear-provider",
      "--clear-reasoning-level",
      "--clear-machine",
      "--json",
    );
    assert.equal(cleared.exitCode, 0, cleared.stderr);
    assert.deepEqual(JSON.parse(cleared.stdout), {
      name: "reviewer",
      description: "",
      prompt: "Review",
      providerId: null,
      model: null,
      reasoningLevel: null,
      permissionMode: "full",
      hostId: null,
      projectId: null,
      groupId: null,
    });
    assert.equal((await list())[0]!.providerId, null);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("`bb specialists update` rejects missing specialist, no-op updates, conflicting flags, and invalid values", async () => {
  const { host, list, cli } = await setup();
  try {
    const missing = await cli("update", "ghost", "--prompt", "Boo");
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stderr, /No specialist named "ghost"/);

    await cli(
      "add",
      "reviewer",
      "--prompt",
      "Review",
      "--provider",
      "codex",
      "--model",
      "gpt-6.3-astra",
      "--reasoning-level",
      "high",
    );

    const noop = await cli("update", "reviewer");
    assert.equal(noop.exitCode, 1);
    assert.match(noop.stderr, /No changes specified/);

    for (const args of [
      ["--provider", "codex", "--clear-provider"],
      ["--model", "gpt-6.3-astra", "--clear-model"],
      ["--reasoning-level", "low", "--clear-reasoning-level"],
      ["--machine", "Studio", "--clear-machine"],
      ["--prompt", "   "],
      ["--reasoning-level", "  "],
    ]) {
      const rejected = await cli("update", "reviewer", ...args);
      assert.equal(rejected.exitCode, 1, args.join(" "));
      assert.notEqual(rejected.stderr, "");
    }

    // Stored specialist is untouched after rejected updates.
    assert.deepEqual((await list())[0], {
      name: "reviewer",
      description: "",
      prompt: "Review",
      providerId: "codex",
      model: "gpt-6.3-astra",
      reasoningLevel: "high",
      permissionMode: "full",
      hostId: null,
      projectId: null,
      groupId: null,
    });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
