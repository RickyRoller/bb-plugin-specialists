import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

async function setup() {
  let spawns = 0;
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const metadata = new Map<string, Record<string, unknown>>();
  const host = createFakePluginHost({
    pluginId: "specialists",
    sdk: {
      threads: {
        get: async ({ threadId }) =>
          threads.get(threadId) ??
          makeThreadResponse({
            id: threadId,
            projectId: "project-1",
            environmentId: "env-1",
          }),
        experimental_listPluginMetadata: async ({ threadIds }) => ({
          threads: threadIds.map((threadId) => ({
            threadId,
            metadata: metadata.get(threadId) ?? {},
          })),
        }),
        spawn: async (args) => {
          spawns++;
          const thread = makeThreadResponse({
            id: `worker-${spawns}`,
            projectId: "project-1",
            environmentId: "env-1",
            parentThreadId: args.parentThreadId ?? null,
            originPluginId: "specialists",
          });
          threads.set(thread.id, thread);
          metadata.set(thread.id, args.pluginMetadata as Record<string, unknown>);
          return thread;
        },
        send: async () => ({}) as any,
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
  });
  await plugin(host.bb);
  for (const name of ["device-validator", "reviewer"]) {
    await host.harness.behavior.callRpc("specialists_save", {
      specialist: {
        name,
        description: "",
        prompt: "Validate",
        providerId: null,
        model: null,
        reasoningLevel: null,
      },
      replaces: null,
    });
  }
  const call = (input: Record<string, unknown>, threadId = "parent-1") =>
    host.harness.behavior.callAgentTool("specialist_handoff", input, {
      threadId,
      projectId: "project-1",
    });
  const text = (result: unknown) =>
    typeof result === "string"
      ? result
      : (result as { content: { text: string }[] }).content[0]!.text;
  return { host, call, text, spawns: () => spawns };
}

test("a follow-up with `thread` goes to the same specialist thread instead of spawning", async () => {
  const s = await setup();
  try {
    const first = s.text(
      await s.call({ specialist: "device-validator", task: "Set up a device" }),
    );
    assert.match(first, /thread: "worker-1"/);
    const second = await s.call({
      specialist: "device-validator",
      task: "Screenshot the profile",
      thread: "worker-1",
    });
    assert.match(s.text(second), /Sent the follow-up .* worker-1/);
    assert.equal(s.spawns(), 1);
    const sends = s.host.harness.inspection.sdk.callsTo("threads.send");
    assert.equal(sends.length, 1);
    const sent = sends[0]![0] as any;
    assert.equal(sent.threadId, "worker-1");
    assert.equal(sent.mode, "queue-if-active");
    assert.equal(sent.senderThreadId, "parent-1");
    assert.match(sent.input[0].text, /Screenshot the profile/);
  } finally {
    await s.host.harness.lifecycle.dispose();
  }
});

test("a follow-up is refused for another specialist's or another caller's thread", async () => {
  const s = await setup();
  try {
    await s.call({ specialist: "device-validator", task: "Set up a device" });
    const wrongSpecialist = (await s.call({
      specialist: "reviewer",
      task: "Review",
      thread: "worker-1",
    })) as any;
    assert.equal(wrongSpecialist.isError, true);
    assert.match(s.text(wrongSpecialist), /not a @reviewer handoff/);
    const wrongCaller = (await s.call(
      { specialist: "device-validator", task: "Again", thread: "worker-1" },
      "someone-else",
    )) as any;
    assert.equal(wrongCaller.isError, true);
    assert.match(s.text(wrongCaller), /another thread/);
    const withModel = (await s.call({
      specialist: "device-validator",
      task: "Again",
      thread: "worker-1",
      model: "other",
    })) as any;
    assert.equal(withModel.isError, true);
    assert.equal(s.host.harness.inspection.sdk.callsTo("threads.send").length, 0);
    assert.equal(s.spawns(), 1);
  } finally {
    await s.host.harness.lifecycle.dispose();
  }
});

const rpcBase = {
  task: "Set up a device",
  projectId: "project-1",
  environmentId: "env-1",
  requestedBy: 'The sage "Dev"',
};

test("specialists_handoff with `thread` follows up a lane's handoff", async () => {
  const s = await setup();
  try {
    const rpc = (input: Record<string, unknown>) =>
      s.host.harness.behavior.callRpc("specialists_handoff", {
        ...rpcBase,
        specialist: "device-validator",
        ...input,
      }) as Promise<{ threadId: string }>;
    const { threadId } = await rpc({ parentThreadId: "lane-1" });
    const result = await rpc({
      task: "Screenshot the profile",
      parentThreadId: "lane-1",
      thread: threadId,
    });
    assert.deepEqual(result, { threadId });
    assert.equal(s.spawns(), 1);
    const sent = s.host.harness.inspection.sdk.callsTo("threads.send")[0]![0] as any;
    assert.equal(sent.threadId, threadId);
    assert.equal(sent.senderThreadId, "lane-1");
    assert.match(sent.input[0].text, /^Follow-up task from thread lane-1\./);
    await assert.rejects(
      rpc({ task: "Again", parentThreadId: "lane-2", thread: threadId }),
      /another thread/,
    );
    await assert.rejects(
      rpc({ task: "Again", thread: threadId }),
      /another thread/,
    );
  } finally {
    await s.host.harness.lifecycle.dispose();
  }
});

test("specialists_handoff with `thread` and no parent names the requester", async () => {
  const s = await setup();
  try {
    const rpc = (input: Record<string, unknown>) =>
      s.host.harness.behavior.callRpc("specialists_handoff", {
        ...rpcBase,
        specialist: "device-validator",
        ...input,
      }) as Promise<{ threadId: string }>;
    const { threadId } = await rpc({});
    assert.deepEqual(await rpc({ task: "Next", thread: threadId }), { threadId });
    const sent = s.host.harness.inspection.sdk.callsTo("threads.send")[0]![0] as any;
    assert.equal(sent.senderThreadId, undefined);
    assert.match(sent.input[0].text, /^Follow-up task from The sage "Dev"\./);
    assert.doesNotMatch(sent.input[0].text, /thread null/);
    // A parented handoff is not this unparented caller's.
    const parented = await rpc({ parentThreadId: "lane-1" });
    await assert.rejects(
      rpc({ task: "Next", thread: parented.threadId }),
      /another thread/,
    );
    await assert.rejects(
      rpc({ specialist: "reviewer", task: "Next", thread: threadId }),
      /not a @reviewer handoff/,
    );
    for (const extra of [
      { override: { model: "other" } },
      { machine: "host-1" },
      { handoffKey: "key-1" },
    ]) {
      await assert.rejects(
        rpc({ task: "Next", thread: threadId, ...extra }),
        /existing model and machine/,
      );
    }
    assert.equal(s.host.harness.inspection.sdk.callsTo("threads.send").length, 1);
    assert.equal(s.spawns(), 2);
  } finally {
    await s.host.harness.lifecycle.dispose();
  }
});
