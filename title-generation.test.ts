import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function setup(options: {
  regenerateTitle?: (threadId: string) => Promise<{ title: string | null }>;
}) {
  const host = createFakePluginHost({
    pluginId: "specialists",
    sdk: {
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "project-1",
            environmentId: "env-1",
            title: "Parent thread",
          }),
        spawn: async () =>
          makeThreadResponse({ id: "worker-1", projectId: "project-1" }),
        update: async ({ threadId, title }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "project-1",
            title: title ?? null,
          }),
        ...(options.regenerateTitle
          ? {
              experimental_regenerateTitle: async ({ threadId }) => ({
                ...makeThreadResponse({ id: threadId, projectId: "project-1" }),
                ...(await options.regenerateTitle!(threadId)),
              }),
            }
          : {}),
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
  });
  await plugin(host.bb);
  await host.harness.behavior.callRpc("specialists_save", {
    specialist: {
      name: "reviewer",
      description: "Code reviewer",
      prompt: "Review carefully",
      providerId: null,
      model: null,
      reasoningLevel: null,
      hostId: null,
    },
    replaces: "reviewer",
  });
  return host;
}

test("handoff generates a title in the background prefixed with '<specialist>: '", async () => {
  const host = await setup({
    regenerateTitle: async () => ({ title: "Audit auth token refresh flow" }),
  });
  try {
    const result = (await host.harness.behavior.callRpc("specialists_handoff", {
      specialist: "reviewer",
      task: "Audit the auth token refresh logic for race conditions",
      projectId: "project-1",
      environmentId: null,
      requestedBy: "Test",
      parentThreadId: "parent-1",
    })) as { threadId: string };
    assert.equal(result.threadId, "worker-1");

    await flushMicrotasks();

    const regenCalls = host.harness.inspection.sdk.callsTo(
      "threads.experimental_regenerateTitle",
    );
    assert.equal(regenCalls.length, 1);
    assert.deepEqual(regenCalls[0]?.[0], { threadId: "worker-1" });

    const updateCalls = host.harness.inspection.sdk.callsTo("threads.update");
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0]?.[0], {
      threadId: "worker-1",
      title: "reviewer: Audit auth token refresh flow",
    });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("generated specialist title strips a redundant specialist prefix", async () => {
  const host = await setup({
    regenerateTitle: async () => ({ title: "Reviewer - Fix login redirect loop" }),
  });
  try {
    await host.harness.behavior.callRpc("specialists_handoff", {
      specialist: "reviewer",
      task: "Fix login redirect loop",
      projectId: "project-1",
      environmentId: null,
      requestedBy: "Test",
    });

    await flushMicrotasks();

    const updateCalls = host.harness.inspection.sdk.callsTo("threads.update");
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0]?.[0], {
      threadId: "worker-1",
      title: "reviewer: Fix login redirect loop",
    });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("handoff succeeds and keeps placeholder title when title generation fails or returns empty", async () => {
  const failingHost = await setup({
    regenerateTitle: async () => {
      throw new Error("Title service unavailable");
    },
  });
  try {
    const result = (await failingHost.harness.behavior.callRpc(
      "specialists_handoff",
      {
        specialist: "reviewer",
        task: "Check CSS alignment",
        projectId: "project-1",
        environmentId: null,
        requestedBy: "Test",
      },
    )) as { threadId: string };
    assert.equal(result.threadId, "worker-1");

    await flushMicrotasks();

    assert.equal(
      failingHost.harness.inspection.sdk.callsTo("threads.update").length,
      0,
    );
  } finally {
    await failingHost.harness.lifecycle.dispose();
  }

  const emptyHost = await setup({
    regenerateTitle: async () => ({ title: "   " }),
  });
  try {
    await emptyHost.harness.behavior.callRpc("specialists_handoff", {
      specialist: "reviewer",
      task: "Check CSS alignment",
      projectId: "project-1",
      environmentId: null,
      requestedBy: "Test",
    });

    await flushMicrotasks();

    assert.equal(
      emptyHost.harness.inspection.sdk.callsTo("threads.update").length,
      0,
    );
  } finally {
    await emptyHost.harness.lifecycle.dispose();
  }
});
