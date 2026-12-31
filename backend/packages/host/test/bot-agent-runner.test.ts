import assert from "node:assert/strict";
import test from "node:test";
import type { AgentLoopPort } from "@engbench/core";
import type { AgentRunInput, AgentRunResult } from "@engbench/protocol";
import { BotAgentRunner } from "../src/bots/bot-agent-runner.ts";
import { FileBotPort } from "../src/bots/file-bot-port.ts";
import { MemoryDataBackend } from "../src/storage/index.ts";

function result(
  input: AgentRunInput,
  status: AgentRunResult["status"],
  runId: string,
): AgentRunResult {
  return {
    version: 1,
    runId,
    threadId: input.threadId!,
    status,
    createdAt: 1,
    updatedAt: 1,
    ...(status === "failed" ? { error: "model failed" } : {}),
  };
}

function agentPort(
  run: (input: AgentRunInput, attempt: number) => Promise<AgentRunResult>,
  inputs: AgentRunInput[],
): AgentLoopPort {
  let attempt = 0;
  return {
    async run(input) {
      inputs.push(structuredClone(input));
      attempt++;
      return run(input, attempt);
    },
    async resume() {
      throw new Error("not used");
    },
    async cancel() {
      throw new Error("not used");
    },
  };
}

test("failed routine releases its claim and a later drain retries then acknowledges", async () => {
  let now = 1_000;
  let id = 0;
  const bots = new FileBotPort(new MemoryDataBackend(), {
    now: () => now,
    createId: () => "id-" + ++id,
  });
  await bots.save({
    name: "Designer",
    job: "Design and inspect the project.",
    workspaceId: "ws",
    threadId: "thread",
    routines: [
      {
        id: "routine",
        prompt: "Inspect the current design.",
        schedule: { kind: "once", at: 1_000 },
        enabled: true,
      },
    ],
    triggers: [],
  });
  const inputs: AgentRunInput[] = [];
  const agent = agentPort(
    async (input, attempt) =>
      result(input, attempt === 1 ? "failed" : "completed", "run-" + attempt),
    inputs,
  );
  const runner = new BotAgentRunner({ bots, agent, now: () => now });

  const first = await runner.runDue({ now });
  assert.equal(first[0]?.status, "retry_scheduled");
  assert.match(first[0]?.error ?? "", /model failed/);
  now = 1_001;
  const second = await runner.runDue({ now });
  assert.equal(second[0]?.status, "acknowledged");
  assert.notEqual(second[0]?.claimId, first[0]?.claimId);
  assert.deepEqual(await runner.runDue({ now }), []);
  assert.equal(inputs.length, 2);
  for (const input of inputs) {
    assert.equal(input.threadId, "thread");
    assert.equal(input.workspaceId, "ws");
    assert.equal(input.projectPath, undefined);
    assert.match(input.prompt, /Design and inspect the project/);
    assert.match(input.prompt, /Inspect the current design/);
    assert.equal(typeof input.metadata?.claimId, "string");
  }
  assert.equal(
    (await bots.get((await bots.list())[0]!.id))?.routines.length,
    0,
  );
  await runner.close();
  await bots.close();
});

test("completed acknowledgement failure stays blocked after lease expiry until explicit retry", async () => {
  let now = 1_000;
  let id = 0;
  const bots = new FileBotPort(new MemoryDataBackend(), {
    now: () => now,
    createId: () => "id-" + ++id,
    claimTimeoutMs: 10,
  });
  const bot = await bots.save({
    name: "Designer",
    job: "Design",
    workspaceId: "ws",
    threadId: "thread",
    routines: [
      {
        id: "routine",
        prompt: "Design",
        schedule: { kind: "once", at: 1_000 },
        enabled: true,
      },
    ],
    triggers: [],
  });
  const acknowledge = bots.acknowledge.bind(bots);
  let loseAcknowledgement = true;
  bots.acknowledge = async (input) => {
    if (loseAcknowledgement) throw new Error("ack lost");
    return acknowledge(input);
  };
  const inputs: AgentRunInput[] = [];
  const agent = agentPort(
    async (input) => result(input, "completed", "run-" + inputs.length),
    inputs,
  );
  const runner = new BotAgentRunner({ bots, agent, now: () => now });

  const first = await runner.runDue({ now });
  assert.equal(first[0]?.status, "settlement_failed");
  assert.match(first[0]?.error ?? "", /not released for automatic retry/);
  now = 2_000;
  assert.deepEqual(
    await runner.runDue({ now }),
    [],
    "expired indeterminate work is not leased again",
  );
  assert.equal(inputs.length, 1);

  assert.equal(
    await bots.fail({
      claimId: first[0]!.claimId!,
      now,
      error: "Reviewed manual retry",
      retry: true,
    }),
    true,
  );
  loseAcknowledgement = false;
  const second = await runner.runDue({ now });
  assert.equal(second[0]?.status, "acknowledged", second[0]?.error);
  assert.notEqual(second[0]?.claimId, first[0]?.claimId);
  assert.equal(inputs.length, 2);
  assert.equal((await bots.get(bot.id))?.routines.length, 0);
  await runner.close();
  await bots.close();
});
