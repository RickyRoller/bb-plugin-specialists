import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server";

async function setup(options: {
  sendResult?: (args: any) => Record<string, unknown>;
} = {}) {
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
        send: async (args) =>
          (options.sendResult ? options.sendResult(args) : {}) as any,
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
  const setStatus = (threadId: string, status: "active" | "idle") => {
    const existing = threads.get(threadId);
    if (existing) threads.set(threadId, { ...existing, status });
  };
  return { host, call, text, spawns: () => spawns, setStatus };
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
    assert.deepEqual(result, { threadId, delivery: "started" });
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
    assert.deepEqual(await rpc({ task: "Next", thread: threadId }), {
      threadId,
      delivery: "started",
    });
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

test("follow-up mode controls steer vs queue delivery and surfaces the outcome", async () => {
  let nextSendResult: Record<string, unknown> = { ok: true, delivery: "sent", messageSequence: 2 };
  const s = await setup({ sendResult: () => nextSendResult });
  try {
    await s.call({ specialist: "device-validator", task: "Build v1" });
    s.setStatus("worker-1", "active");

    // Steer into an active turn.
    const steered = await s.call({
      specialist: "device-validator",
      task: "Also support Anim Lab",
      thread: "worker-1",
      mode: "steer",
    });
    assert.match(s.text(steered), /^Steered @device-validator's active turn in thread worker-1/);
    const send1 = s.host.harness.inspection.sdk.callsTo("threads.send")[0]![0] as any;
    assert.equal(send1.mode, "steer-if-supported");

    // Steer requested, but provider fell back to queueing.
    nextSendResult = { ok: true, delivery: "queued", queuedMessage: { id: "q1" } };
    const fellBack = await s.call({
      specialist: "device-validator",
      task: "Include HUD too",
      thread: "worker-1",
      mode: "steer",
    });
    assert.match(
      s.text(fellBack),
      /^Queued the follow-up for @device-validator behind its active turn in thread worker-1 \(steering mid-turn was not supported/,
    );

    // Explicit queue while active.
    const queued = await s.call({
      specialist: "device-validator",
      task: "Run regression suite next",
      thread: "worker-1",
      mode: "queue",
    });
    assert.match(
      s.text(queued),
      /^Queued the follow-up for @device-validator behind its active turn in thread worker-1 \(reference/,
    );
    const send3 = s.host.harness.inspection.sdk.callsTo("threads.send")[2]![0] as any;
    assert.equal(send3.mode, "queue-if-active");

    // Steer on an idle thread starts a new turn.
    s.setStatus("worker-1", "idle");
    nextSendResult = { ok: true, delivery: "sent", messageSequence: 5 };
    const started = await s.call({
      specialist: "device-validator",
      task: "Start phase 2",
      thread: "worker-1",
      mode: "steer",
    });
    assert.match(s.text(started), /^Sent the follow-up to @device-validator in thread worker-1/);

    // Reject mode when thread is omitted (tool & RPC).
    const toolErr = (await s.call({
      specialist: "device-validator",
      task: "Fresh task",
      mode: "steer",
    })) as any;
    assert.equal(toolErr.isError, true);
    assert.match(s.text(toolErr), /only applies when `thread` is provided/);

    await assert.rejects(
      s.host.harness.behavior.callRpc("specialists_handoff", {
        ...rpcBase,
        specialist: "device-validator",
        mode: "steer",
      }),
      /only applies when `thread` is provided/,
    );

    // RPC surfaces delivery outcome for steered & queued follow-ups.
    const rpc = (input: Record<string, unknown>) =>
      s.host.harness.behavior.callRpc("specialists_handoff", {
        ...rpcBase,
        specialist: "device-validator",
        ...input,
      });
    const spawned = (await rpc({})) as { threadId: string; delivery?: string };
    assert.equal(spawned.delivery, "started");
    s.setStatus(spawned.threadId, "active");
    nextSendResult = { ok: true, delivery: "sent", messageSequence: 3 };
    assert.deepEqual(
      await rpc({ task: "Pivot now", thread: spawned.threadId, mode: "steer" }),
      { threadId: spawned.threadId, delivery: "steered" },
    );
    nextSendResult = { ok: true, delivery: "queued", queuedMessage: { id: "q2" } };
    assert.deepEqual(
      await rpc({ task: "Next step", thread: spawned.threadId, mode: "queue" }),
      { threadId: spawned.threadId, delivery: "queued" },
    );
  } finally {
    await s.host.harness.lifecycle.dispose();
  }
});
