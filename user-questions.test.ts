import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin, { isUserQuestionInteraction } from "./server";

async function setup(options: { resolveFails?: boolean } = {}) {
  const host = createFakePluginHost({
    pluginId: "specialists",
    sdk: {
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "project-1",
            environmentId: "env-1",
          }),
        spawn: async (args) =>
          makeThreadResponse({
            id: "worker-1",
            projectId: "project-1",
            environmentId: "env-1",
            parentThreadId: args.parentThreadId ?? null,
            originPluginId: "specialists",
          }),
        interactions: {
          resolve: async (args) => {
            if (options.resolveFails) throw new Error("resolve rejected");
            return { id: args.interactionId, status: "resolved" } as any;
          },
          cancel: async (args) =>
            ({ id: args.interactionId, status: "cancelled" }) as any,
        },
      },
      plugins: { callRpc: async () => ({ ok: true }) },
    },
  });
  await plugin(host.bb);
  await host.harness.behavior.callRpc("specialists_save", {
    specialist: {
      name: "character-artist",
      description: "3D character artist",
      prompt: "Model characters.",
      providerId: "codex",
      model: "gpt-6.3-astra",
      reasoningLevel: "high",
    },
    replaces: null,
  });
  return host;
}

test("handoff prompt instructs specialist never to use ask-user-question tools", async () => {
  const host = await setup();
  try {
    await host.harness.behavior.callAgentTool(
      "specialist_handoff",
      { specialist: "character-artist", task: "Model helmet" },
      { threadId: "parent-1", projectId: "project-1" },
    );
    const spawns = host.harness.inspection.sdk.callsTo("threads.spawn");
    assert.equal(spawns.length, 1);
    const prompt = (spawns[0]![0] as { prompt: string }).prompt;
    assert.match(prompt, /specialist thread delegated by a parent/i);
    assert.match(prompt, /talk to your parent/i);
    assert.match(prompt, /follow-up on this same thread/i);
    assert.match(prompt, /request_user_input_async/);
    assert.match(prompt, /ask_question/);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("isUserQuestionInteraction matches native and plugin user-question interactions only", () => {
  assert.equal(
    isUserQuestionInteraction({
      payload: {
        kind: "user_question",
        questions: [],
      },
    } as any),
    true,
  );
  assert.equal(
    isUserQuestionInteraction({
      origin: {
        kind: "plugin",
        pluginId: "provider-codex",
        rendererId: "async-question",
      },
      payload: {
        kind: "plugin",
        title: "May I run Gate 1?",
        data: { questions: [] },
      },
    } as any),
    true,
  );
  assert.equal(
    isUserQuestionInteraction({
      origin: {
        kind: "plugin",
        pluginId: "ask-user-question",
        rendererId: "question",
      },
      payload: {
        kind: "plugin",
        title: "Pick one",
        data: {},
      },
    } as any),
    true,
  );
  assert.equal(
    isUserQuestionInteraction({
      origin: {
        kind: "plugin",
        pluginId: "provider-codex",
        rendererId: "mcp-elicitation",
      },
      payload: {
        kind: "plugin",
        title: "Allow MCP tool?",
        data: {},
      },
    } as any),
    false,
  );
  assert.equal(
    isUserQuestionInteraction({
      payload: {
        kind: "command_approval",
        command: "rm -rf build",
      },
    } as any),
    false,
  );
});

test("interaction.pending auto-answers blocking user_question on specialist threads", async () => {
  const host = await setup();
  try {
    const specialistThread = makeThreadResponse({
      id: "thr_spec_1",
      projectId: "project-1",
      environmentId: "env-1",
      originPluginId: "specialists",
    });
    await host.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: specialistThread,
      interaction: {
        id: "int_q1",
        threadId: "thr_spec_1",
        status: "pending",
        statusReason: null,
        createdAt: 1,
        expiresAt: null,
        resolvedAt: null,
        turnId: "turn_1",
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "q1",
              prompt: "Should I proceed?",
              allowFreeText: true,
              multiSelect: false,
              required: true,
              options: [{ label: "Yes", value: "yes" }],
            },
          ],
        },
        resolution: null,
      } as any,
    });

    const resolves = host.harness.inspection.sdk.callsTo(
      "threads.interactions.resolve",
    );
    const cancels = host.harness.inspection.sdk.callsTo(
      "threads.interactions.cancel",
    );
    assert.equal(resolves.length, 1);
    assert.equal(cancels.length, 0);
    const arg = resolves[0]![0] as any;
    assert.equal(arg.threadId, "thr_spec_1");
    assert.equal(arg.interactionId, "int_q1");
    assert.equal(arg.resolution.kind, "user_answer");
    assert.match(arg.resolution.answers.q1.freeText, /No human user/i);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("interaction.pending cancels Codex async-question and non-freeText or failed user_question on specialist threads", async () => {
  const host = await setup({ resolveFails: true });
  try {
    const specialistThread = makeThreadResponse({
      id: "thr_spec_2",
      projectId: "project-1",
      environmentId: "env-1",
      originPluginId: "specialists",
    });

    // Codex request_user_input_async
    await host.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: specialistThread,
      interaction: {
        id: "pint_async_1",
        threadId: "thr_spec_2",
        status: "pending",
        statusReason: null,
        createdAt: 1,
        expiresAt: null,
        resolvedAt: null,
        turnId: null,
        origin: {
          kind: "plugin",
          pluginId: "provider-codex",
          rendererId: "async-question",
        },
        payload: {
          kind: "plugin",
          title: "May I run Gate 1?",
          data: { questions: [{ title: "May I run Gate 1?", options: ["Yes", "No"] }] },
        },
        resolution: null,
      } as any,
    });

    // Blocking user_question where resolve throws -> falls back to cancel
    await host.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: specialistThread,
      interaction: {
        id: "int_q2",
        threadId: "thr_spec_2",
        status: "pending",
        statusReason: null,
        createdAt: 1,
        expiresAt: null,
        resolvedAt: null,
        turnId: "turn_2",
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "q1",
              prompt: "Pick one",
              allowFreeText: true,
              multiSelect: false,
              required: true,
            },
          ],
        },
        resolution: null,
      } as any,
    });

    // Non-question interaction on specialist thread -> untouched
    await host.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: specialistThread,
      interaction: {
        id: "pint_mcp_1",
        threadId: "thr_spec_2",
        status: "pending",
        statusReason: null,
        createdAt: 1,
        expiresAt: null,
        resolvedAt: null,
        turnId: "turn_3",
        origin: {
          kind: "plugin",
          pluginId: "provider-codex",
          rendererId: "mcp-elicitation",
        },
        payload: {
          kind: "plugin",
          title: "Allow MCP tool?",
          data: {},
        },
        resolution: null,
      } as any,
    });

    // User-question on a normal (non-specialist) thread -> untouched
    await host.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: makeThreadResponse({
        id: "thr_normal_1",
        projectId: "project-1",
        environmentId: "env-1",
        originPluginId: null,
      }),
      interaction: {
        id: "pint_normal_1",
        threadId: "thr_normal_1",
        status: "pending",
        statusReason: null,
        createdAt: 1,
        expiresAt: null,
        resolvedAt: null,
        turnId: null,
        origin: {
          kind: "plugin",
          pluginId: "provider-codex",
          rendererId: "async-question",
        },
        payload: {
          kind: "plugin",
          title: "Normal user question",
          data: { questions: [] },
        },
        resolution: null,
      } as any,
    });

    const cancels = host.harness.inspection.sdk.callsTo(
      "threads.interactions.cancel",
    );
    assert.deepEqual(
      cancels.map((c) => (c[0] as any).interactionId),
      ["pint_async_1", "int_q2"],
    );
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
