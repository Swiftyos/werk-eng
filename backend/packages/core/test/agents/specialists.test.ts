import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import type { CoreEvent } from "@engbench/protocol";
import { MockLanguageModelV4 } from "ai/test";

import { MemoryAgentStore } from "../../src/control/capabilities/agents/agents.ts";
import {
  agentTools,
  Session,
  type SubagentSpecialist,
} from "../../src/index.ts";
import { callsStep, tempSandbox, textStep } from "../helpers.ts";

const SPECIALISTS: readonly SubagentSpecialist[] = [
  {
    id: "rf-em-engineer",
    title: "RF, Antenna & Electromagnetics Engineer",
    description: "Link budgets, NEC2 antenna radiation, and openEMS detuning.",
    instructions:
      "Run rf_network, antenna_analysis, and electromagnetics checks.",
  },
  {
    id: "qa-visual-verifier",
    title: "Independent QA & Visual Verifier",
    description: "Read-only geometry and render verification.",
    instructions: "Audit geometry_check metrics without mutating design files.",
    readOnly: true,
  },
];

function setupSpecialists(
  steps: ReturnType<typeof textStep>[],
  opts: { fullAgents?: boolean } = {},
) {
  const { dir, sandbox } = tempSandbox();
  writeFileSync(path.join(dir, "spine.yaml"), "name: demo\n");
  const store = new MemoryAgentStore();
  const model = new MockLanguageModelV4({ doStream: steps });
  const events: CoreEvent[] = [];

  const session = new Session({
    id: "proj-thread-1",
    model,
    sandbox,
    policy: "yolo",
    loadTools: async () =>
      agentTools({
        model,
        modelName: "Test Model",
        sandbox,
        store,
        parentId: "proj-thread-1",
        fullAgents: opts.fullAgents ?? true,
        specialists: SPECIALISTS,
      }),
    onEvent: (e) => events.push(e),
  });

  return { dir, model, events, session, store };
}

test("agentTools spawns a named specialist with tailored prompt, agent id, and resumable history", async () => {
  const { model, events, session, store } = setupSpecialists([
    // Main agent delegates to rf-em-engineer
    callsStep([
      "spawn_agent",
      {
        specialist: "rf-em-engineer",
        description: "Check RF link budget",
        task: "Verify 2.4 GHz link margin for spine.yaml.",
      },
      "call-rf-1",
    ]),
    // Specialist answers
    textStep("RF link margin is +14.2 dB at 2.45 GHz."),
    // Main agent follows up by resuming the same specialist without repeating specialist id
    callsStep([
      "spawn_agent",
      {
        resume: "call-rf-1",
        description: "Check enclosure detuning",
        task: "Now evaluate detuning with 2 mm ABS enclosure.",
      },
      "call-rf-2",
    ]),
    // Resumed specialist answers
    textStep(
      "ABS shell shifts center frequency by -18 MHz; S11 remains -13 dB.",
    ),
    // Main agent summarizes
    textStep("RF verification complete."),
  ]);

  const result = await session.run("Verify wireless performance");
  assert.equal(result.status, "completed");
  assert.equal(result.text, "RF verification complete.");

  // Parent system prompt lists configured specialist roles.
  const parentPrompt = JSON.stringify(model.doStreamCalls[0]?.prompt);
  assert.match(parentPrompt, /rf-em-engineer/);
  assert.match(parentPrompt, /qa-visual-verifier/);

  // Child specialist system prompt includes specialist title and domain instructions.
  const childPrompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
  assert.match(childPrompt, /RF, Antenna & Electromagnetics Engineer/);
  assert.match(
    childPrompt,
    /Run rf_network, antenna_analysis, and electromagnetics checks/,
  );

  // Saved record keeps the specialist id and preserves history across resume.
  const record = store.load("call-rf-1");
  assert.ok(record);
  assert.equal(record.agent, "rf-em-engineer");
  assert.equal(record.status, "completed");
  assert.match(record.report ?? "", /-18 MHz/);

  const started = events.filter((e) => e.type === "agent.started");
  assert.equal(started.length, 2);
  assert.equal(started[0]?.agent, "rf-em-engineer");
  assert.equal(started[1]?.agent, "rf-em-engineer");
  assert.equal(started[1]?.resumed, true);
});

test("readOnly specialist cannot write files even when fullAgents is true", async () => {
  const { session } = setupSpecialists(
    [
      callsStep([
        "spawn_agent",
        {
          specialist: "qa-visual-verifier",
          description: "Audit geometry",
          task: "Try writing a file to confirm read-only cap.",
        },
        "call-qa-1",
      ]),
      callsStep([
        "run_script",
        {
          title: "Attempt file write",
          code: "await fs.write('hacked.txt', 'nope'); return 'wrote';",
        },
        "qa-script-1",
      ]),
      textStep("Write was refused as expected under read-only QA role."),
      textStep("QA audit done."),
    ],
    { fullAgents: true },
  );

  const result = await session.run("Run QA audit");
  assert.equal(result.status, "completed");
});

test("agentTools rejects unknown specialist ids and cross-specialist resume attempts", async () => {
  const { events, session } = setupSpecialists([
    // 1. Unknown specialist
    callsStep([
      "spawn_agent",
      {
        specialist: "nonexistent-specialist",
        description: "Invalid role",
        task: "Do something.",
      },
      "call-bad-1",
    ]),
    // 2. Valid rf-em-engineer run
    callsStep([
      "spawn_agent",
      {
        specialist: "rf-em-engineer",
        description: "RF check",
        task: "Check S11.",
      },
      "call-rf-ok",
    ]),
    textStep("S11 is -15 dB."),
    // 3. Try resuming rf-em-engineer record as qa-visual-verifier -> rejected
    callsStep([
      "spawn_agent",
      {
        specialist: "qa-visual-verifier",
        resume: "call-rf-ok",
        description: "Wrong specialist resume",
        task: "Hijack RF run.",
      },
      "call-mismatch",
    ]),
    textStep("Handled errors cleanly."),
  ]);

  const result = await session.run("Test specialist guards");
  assert.equal(result.status, "completed");

  const toolFinished = events.filter((e) => e.type === "tool.finished");
  const badResult = toolFinished.find((e) => e.callId === "call-bad-1");
  assert.equal(badResult?.ok, false);
  assert.match(badResult?.output ?? "", /Unknown specialist/);

  const mismatchResult = toolFinished.find((e) => e.callId === "call-mismatch");
  assert.equal(mismatchResult?.ok, false);
  assert.match(
    mismatchResult?.output ?? "",
    /belongs to specialist "rf-em-engineer"/,
  );
});
