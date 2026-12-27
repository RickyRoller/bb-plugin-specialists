import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

async function setup() {
  const host = createFakePluginHost({
    pluginId: "specialists",
    sdk: {
      hosts: { list: async () => [] },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
  });
  await plugin(host.bb);
  return host;
}

test("registers the specialist mention provider for both @ and ! triggers", async () => {
  const host = await setup();
  try {
    const provider = host.harness.registrations.mentionProviders.find(
      (each) => each.id === "specialist",
    );
    assert.ok(provider, "expected specialist mention provider");
    assert.deepEqual(provider.triggers, ["@", "!"]);

    assert.equal(
      (
        await host.harness.behavior.runCli(
          [
            "add",
            "game-developer",
            "--description",
            "Unreal Engine implementation",
            "--prompt",
            "Build game features",
          ],
          {},
        )
      ).exitCode,
      0,
    );

    const results = await provider.search({
      query: "game",
      projectId: "proj-1",
      threadId: "thr-1",
    } as any);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.id, "game-developer");

    const resolved = await provider.resolve("game-developer");
    assert.match(resolved.context, /game-developer/);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("strips a leading ! or @ from specialist names", async () => {
  const host = await setup();
  try {
    assert.equal(
      (
        await host.harness.behavior.runCli(
          ["add", "!reviewer", "--prompt", "Review code"],
          {},
        )
      ).exitCode,
      0,
    );

    const showBang = await host.harness.behavior.runCli(
      ["show", "!reviewer", "--json"],
      {},
    );
    assert.equal(showBang.exitCode, 0);
    assert.equal(JSON.parse(showBang.stdout).name, "reviewer");

    const showAt = await host.harness.behavior.runCli(
      ["show", "@reviewer", "--json"],
      {},
    );
    assert.equal(showAt.exitCode, 0);
    assert.equal(JSON.parse(showAt.stdout).name, "reviewer");
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
