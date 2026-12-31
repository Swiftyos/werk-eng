import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { listSkills, skillRoots } from "@engbench/core";
import type { EngineeringRpc } from "@engbench/protocol";
import type { LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  buildChiefEngineerInstructions,
  CHIEF_ENGINEER_INSTRUCTIONS,
  DELEGATE_SPECIALIST_TOOL,
  ENGINEERING_SPECIALISTS,
  engineeringToolDefinitions,
  getEngineeringSpecialist,
  PersistentAgentLoop,
  type ModelAdapter,
} from "../src/agent/index.ts";
import { FileDataBackend, FileThreadLog } from "../src/storage/index.ts";
import { FileThreadAdapter } from "../src/threads/index.ts";

interface FakeStep {
  text?: string;
  calls?: Array<{ id: string; name: string; input: unknown }>;
}

function fakeModel(steps: FakeStep[]) {
  const calls: Array<{ prompt: unknown; tools: unknown }> = [];
  let index = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      calls.push({ prompt: options.prompt, tools: options.tools });
      const step = steps[index++];
      assert.ok(step, "unexpected extra model call #" + index);
      const content = [
        ...(step.text !== undefined
          ? [{ type: "text" as const, text: step.text }]
          : []),
        ...(step.calls ?? []).map((call) => ({
          type: "tool-call" as const,
          toolCallId: call.id,
          toolName: call.name,
          input: JSON.stringify(call.input),
        })),
      ];
      const finish = step.calls?.length ? "tool-calls" : "stop";
      return {
        content,
        finishReason: { unified: finish, raw: finish },
        usage: {
          inputTokens: {
            total: 10,
            noCache: 10,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: 5,
            text: 5,
            reasoning: undefined,
          },
        },
        warnings: [],
      };
    },
  });
  return { model: model as LanguageModel, calls };
}

test("built-in engineering playbook skills load cleanly from packages/host/skills", async () => {
  const appSkillsDir = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "../skills",
  );
  const view = await listSkills(null, skillRoots([], null, appSkillsDir));
  assert.deepEqual(view.problems, []);
  const names = new Set(view.skills.map((skill) => skill.name));
  for (const expected of [
    "engineering-physical-reality-gate",
    "solidcraft-cad-playbook",
    "kicad-4layer-pcb-playbook",
    "calculix-gmsh-fea-playbook",
    "rf-em-simulation-playbook",
  ]) {
    assert.ok(names.has(expected), "missing built-in skill: " + expected);
  }
});

test("Chief Engineer instructions and specialist registry cover all 6 project-scoped roles", () => {
  const ids = ENGINEERING_SPECIALISTS.map((s) => s.id);
  assert.deepEqual(ids, [
    "mechanical-cad",
    "electronics-pcb",
    "rf-em-engineer",
    "fea-thermal",
    "dfm-workshop",
    "qa-visual-verifier",
  ]);
  const qa = getEngineeringSpecialist("qa-visual-verifier");
  assert.ok(qa);
  assert.equal(qa.readOnly, true);
  assert.ok(!qa.allowMethods.includes("eng_write_source"));
  assert.ok(!qa.allowMethods.includes("eng_update_node"));

  const rf = getEngineeringSpecialist("rf-em-engineer");
  assert.ok(rf);
  assert.match(rf.instructions, /rf_network/);
  assert.match(rf.instructions, /antenna_analysis/);
  assert.match(rf.instructions, /electromagnetics/);

  const instructions = buildChiefEngineerInstructions();
  assert.ok(instructions.includes(CHIEF_ENGINEER_INSTRUCTIONS));
  assert.match(instructions, /Physical Reality Gate/);
  assert.match(instructions, /rf-em-engineer/);
  assert.match(instructions, /specialist_delegate/);
});

test("PersistentAgentLoop chiefEngineer delegates project-scoped specialists, enforces method caps, and supports resume", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "engbench-specialists-"));
  const backend = new FileDataBackend(path.join(dir, "data"));
  const log = new FileThreadLog(path.join(dir, "logs"));
  const threads = new FileThreadAdapter({ backend, threadLog: log });
  t.after(async () => {
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  });

  const rpcCalls: Array<{ method: string; input: Record<string, unknown> }> =
    [];
  const rpc: EngineeringRpc = {
    request: async <T = unknown>(
      method: string,
      input: Record<string, unknown>,
    ) => {
      rpcCalls.push({
        method,
        input: (input ?? {}) as Record<string, unknown>,
      });
      return { ok: true, method } as T;
    },
  };

  let idSeq = 0;
  const ids = () => "id-" + String(++idSeq);

  const fake = fakeModel([
    // 1. Chief Engineer delegates to rf-em-engineer
    {
      calls: [
        {
          id: "tc-delegate-rf",
          name: DELEGATE_SPECIALIST_TOOL,
          input: {
            specialist: "rf-em-engineer",
            task: "Run rf_network link budget check.",
          },
        },
      ],
    },
    // 2. rf-em-engineer executes scoped solver_rf_network (project_path inherited from Chief Engineer)
    {
      calls: [
        {
          id: "tc-rf-run",
          name: "solver_rf_network",
          input: {
            project_path: "/projects/radio-node",
          },
        },
      ],
    },
    // 3. rf-em-engineer returns findings
    { text: "Link budget passed with +12 dB margin." },
    // 4. Chief Engineer delegates to read-only qa-visual-verifier
    {
      calls: [
        {
          id: "tc-delegate-qa",
          name: DELEGATE_SPECIALIST_TOOL,
          input: {
            specialist: "qa-visual-verifier",
            task: "Verify geometry without modifying source files.",
          },
        },
      ],
    },
    // 5. qa-visual-verifier attempts disallowed eng_write_source -> host blocks before RPC
    {
      calls: [
        {
          id: "tc-qa-write",
          name: "project_write_source",
          input: {
            project_path: "/projects/radio-node",
            path: "scripts/part.py",
            content: "# unauthorized",
          },
        },
      ],
    },
    // 6. qa-visual-verifier reports result
    { text: "QA verified; write tool is not allowlisted for QA." },
    // 7. Chief Engineer resumes the rf-em-engineer run by runId (id-2)
    {
      calls: [
        {
          id: "tc-resume-rf",
          name: DELEGATE_SPECIALIST_TOOL,
          input: {
            specialist: "rf-em-engineer",
            task: "Also check NEC2 VSWR.",
            resume_run_id: "id-2",
          },
        },
      ],
    },
    // 8. Resumed rf-em-engineer responds
    { text: "NEC2 VSWR is 1.35:1 at center frequency." },
    // 9. Chief Engineer signs off
    { text: "All gates verified by project-scoped specialist team." },
  ]);

  const loop = new PersistentAgentLoop({
    threads,
    backend,
    rpc,
    resolveModel: () => fake.model,
    allowMethods: [
      "eng_inspect",
      "eng_validate",
      "eng_write_source",
      "eng_run",
      "eng_get_run",
    ],
    chiefEngineer: true,
    idGenerator: ids,
  });

  const run = await loop.run({
    workspaceId: "ws-radio",
    projectPath: "/projects/radio-node",
    prompt: "Verify RF performance and run independent QA audit.",
  });

  assert.equal(run.status, "completed");
  assert.equal(
    run.output,
    "All gates verified by project-scoped specialist team.",
  );

  // Only rf-em-engineer's eng_run reached RPC; qa-visual-verifier's eng_write_source was blocked!
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0]?.method, "eng_run");
  assert.equal(rpcCalls[0]?.input.project_path, "/projects/radio-node");
  assert.equal(rpcCalls[0]?.input.adapter, "rf_network");

  // Verify child specialist runs inherited exact workspaceId & projectPath.
  const allRuns = await loop.listRuns();
  const rfChildRuns = allRuns.filter(
    (candidate) => candidate.metadata?.specialist === "rf-em-engineer",
  );
  assert.equal(rfChildRuns.length, 2); // initial + resumed
  for (const child of rfChildRuns) {
    assert.equal(child.workspaceId, "ws-radio");
    assert.equal(child.projectPath, "/projects/radio-node");
  }
  assert.equal(rfChildRuns[1]?.sourceRunId, rfChildRuns[0]?.runId);

  // Parent thread recorded specialist lifecycle audit events.
  const resumedParent = await threads.resume({ threadId: run.threadId });
  assert.equal(resumedParent.resumed, true);
  const eventTypes = resumedParent.events.map((event) => event.type);
  assert.equal(
    eventTypes.filter((type) => type === "agent.specialist.started").length,
    3,
  );
  assert.equal(
    eventTypes.filter((type) => type === "agent.specialist.finished").length,
    3,
  );
});

test("aborting a parent Chief Engineer run cancels newly delegated specialist subagents", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "engbench-specialist-abort-"));
  const backend = new FileDataBackend(path.join(dir, "data"));
  const log = new FileThreadLog(path.join(dir, "logs"));
  const threads = new FileThreadAdapter({ backend, threadLog: log });
  t.after(async () => {
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  });

  const rpc: EngineeringRpc = {
    request: async <T = unknown>() => ({ ok: true }) as T,
  };

  let childStartedResolve: (() => void) | undefined;
  const childStarted = new Promise<void>((resolve) => {
    childStartedResolve = resolve;
  });
  let childAborted = false;
  let stepIndex = 0;

  const modelAdapter = {
    generate: async (request: { abortSignal: AbortSignal }) => {
      const idx = stepIndex++;
      if (idx === 0) {
        return {
          text: "",
          finishReason: "tool-calls" as const,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          toolCalls: [
            {
              toolCallId: "tc-delegate-abort",
              toolName: DELEGATE_SPECIALIST_TOOL,
              input: {
                specialist: "rf-em-engineer",
                task: "Long-running RF simulation",
              },
            },
          ],
        };
      }
      childStartedResolve?.();
      return await new Promise<never>((_resolve, reject) => {
        const onAbort = () => {
          childAborted = true;
          reject(request.abortSignal.reason ?? new Error("Child aborted"));
        };
        if (request.abortSignal.aborted) {
          onAbort();
          return;
        }
        request.abortSignal.addEventListener("abort", onAbort, { once: true });
      });
    },
  };

  const loop = new PersistentAgentLoop({
    threads,
    backend,
    rpc,
    modelAdapter,
    resolveModel: () => new MockLanguageModelV3({}) as LanguageModel,
    allowMethods: ["eng_inspect", "eng_run"],
    chiefEngineer: true,
  });

  const parentThread = await threads.start({
    workspaceId: "ws-abort",
    projectPath: "/projects/radio-node",
    prompt: "Run RF specialist",
    title: "Abort parent",
  });
  const parentPromise = loop.run({
    workspaceId: "ws-abort",
    threadId: parentThread.id,
    projectPath: "/projects/radio-node",
    prompt: "Run RF specialist",
  });

  await childStarted;
  const cancelledParent = await loop.cancel({
    threadId: parentThread.id,
    reason: "User stopped parent",
  });
  assert.equal(cancelledParent.status, "cancelled");
  const parentResult = await parentPromise;
  assert.equal(parentResult.status, "cancelled");
  assert.equal(childAborted, true);

  // Give the child loop a tick to finalize its cancelled status in storage.
  for (let i = 0; i < 20; i++) {
    const allRuns = await loop.listRuns();
    const child = allRuns.find(
      (candidate) => candidate.metadata?.specialist === "rf-em-engineer",
    );
    if (child?.status === "cancelled") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const childRuns = (await loop.listRuns()).filter(
    (candidate) => candidate.metadata?.specialist === "rf-em-engineer",
  );
  assert.equal(childRuns.length, 1);
  assert.equal(childRuns[0]?.status, "cancelled");

  // Verify started/finished events are paired on parent abort.
  const parentEvents = (
    await threads.resume({ threadId: parentThread.id })
  ).events.filter((e) => e.type.startsWith("agent.specialist."));
  assert.equal(
    parentEvents.filter((e) => e.type === "agent.specialist.started").length,
    1,
  );
  assert.equal(
    parentEvents.filter((e) => e.type === "agent.specialist.finished").length,
    1,
  );
});

test("failed specialist delegation preserves runId, status, recovery hint, and persisted output", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "engbench-specialists-fail-"));
  const backend = new FileDataBackend(path.join(dir, "data"));
  const log = new FileThreadLog(path.join(dir, "logs"));
  const threads = new FileThreadAdapter({ backend, threadLog: log });
  t.after(async () => {
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  });
  let modelStepCount = 0;
  let sawErrorText = "";
  const modelAdapter: ModelAdapter = {
    async generate(request) {
      modelStepCount++;
      if (modelStepCount === 1) {
        return {
          text: "",
          toolCalls: [
            {
              toolCallId: "delegate-fail-1",
              toolName: DELEGATE_SPECIALIST_TOOL,
              input: {
                specialist: "rf-em-engineer",
                task: "Check antenna matching",
              },
            },
          ],
          finishReason: "tool-calls",
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        };
      }
      if (modelStepCount === 2) {
        return {
          text: "",
          toolCalls: [],
          finishReason: "error",
          usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
        };
      }
      const toolMsg = request.messages.find((m) => m.role === "tool");
      if (toolMsg && Array.isArray(toolMsg.content)) {
        const part = toolMsg.content[0] as { output?: { value?: string } };
        sawErrorText = String(part?.output?.value ?? "");
      }
      return {
        text: "Saw specialist failure and recovery runId.",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      };
    },
  };
  const rpc: EngineeringRpc = {
    async request<T>(): Promise<T> {
      return {} as T;
    },
  };
  const loop = new PersistentAgentLoop({
    threads,
    backend,
    rpc,
    modelAdapter,
    resolveModel: () => new MockLanguageModelV3({}) as LanguageModel,
    allowMethods: ["eng_inspect", "eng_run"],
    chiefEngineer: true,
  });
  const parentRun = await loop.run({
    workspaceId: "ws-fail",
    projectPath: "/projects/radio-node",
    prompt: "Delegate RF check",
  });
  assert.equal(parentRun.status, "completed");

  const childRuns = (await loop.listRuns()).filter(
    (candidate) => candidate.metadata?.specialist === "rf-em-engineer",
  );
  assert.equal(childRuns.length, 1);
  const childRunId = childRuns[0]!.runId;

  assert.match(sawErrorText, new RegExp(childRunId));
  assert.match(sawErrorText, /status: failed/);
  assert.ok(
    sawErrorText.includes(
      'Resume with specialist_delegate({ specialist: "rf-em-engineer", resume_run_id: ' +
        JSON.stringify(childRunId),
    ),
    "error text must include explicit delegate_specialist resume hint",
  );

  const parentMessages = (
    await threads.resume({ threadId: parentRun.threadId })
  ).messages;
  const toolResultMsg = parentMessages.find((m) => m.role === "tool");
  assert.equal(toolResultMsg?.toolResult?.ok, false);
  const persistedOutput = toolResultMsg?.toolResult?.output as
    { runId?: string; status?: string; specialist?: string } | undefined;
  assert.equal(persistedOutput?.runId, childRunId);
  assert.equal(persistedOutput?.status, "failed");
  assert.equal(persistedOutput?.specialist, "rf-em-engineer");
});

test("Chief Engineer strict orchestrator enforces tool boundary, runs parallel specialists concurrently, and streams live specialist sub-steps", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "engbench-parallel-spec-"));
  const backend = new FileDataBackend(path.join(dir, "data"));
  const log = new FileThreadLog(path.join(dir, "logs"));
  const threads = new FileThreadAdapter({ backend, threadLog: log });
  t.after(async () => {
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  });

  const rpc: EngineeringRpc = {
    request: async <T = unknown>(method: string) => ({ ok: true, method }) as T,
  };

  let chiefToolNames: string[] = [];
  let rfEntered = false;
  let dfmEntered = false;
  let releaseBarrier: (() => void) | undefined;
  const bothEntered = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  const childStepCounts = new Map<string, number>();
  const modelAdapter: ModelAdapter = {
    async generate(request) {
      if (!request.instructions.startsWith("Specialist role:")) {
        chiefToolNames = request.tools.map((tool) => tool.name);
        const alreadyDelegated = request.messages.some(
          (m) => m.role === "tool",
        );
        if (!alreadyDelegated) {
          return {
            text: "Delegating RF and DFM analysis in parallel.",
            toolCalls: [
              {
                toolCallId: "tc-par-rf",
                toolName: DELEGATE_SPECIALIST_TOOL,
                input: {
                  specialist: "rf-em-engineer",
                  task: "Run rf_network check.",
                },
              },
              {
                toolCallId: "tc-par-dfm",
                toolName: DELEGATE_SPECIALIST_TOOL,
                input: {
                  specialist: "dfm-workshop",
                  task: "Run workshop DFM check.",
                },
              },
            ],
            finishReason: "tool-calls",
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          };
        }
        return {
          text: "Both specialists completed in parallel.",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 25, outputTokens: 10, totalTokens: 35 },
        };
      }

      const isRf = request.instructions.includes("(rf-em-engineer)");
      const key = isRf ? "rf" : "dfm";
      const step = (childStepCounts.get(key) ?? 0) + 1;
      childStepCounts.set(key, step);

      if (step === 1) {
        if (isRf) rfEntered = true;
        else dfmEntered = true;
        if (rfEntered && dfmEntered) releaseBarrier?.();
        // Wait until BOTH specialists are running concurrently; sequential execution would time out.
        await Promise.race([
          bothEntered,
          new Promise<void>((_resolve, reject) =>
            setTimeout(
              () => reject(new Error("Specialists did not run in parallel")),
              2_000,
            ),
          ),
        ]);
        return {
          text: "",
          toolCalls: [
            {
              toolCallId: isRf ? "tc-rf-run-1" : "tc-dfm-run-1",
              toolName: isRf ? "solver_rf_network" : "solver_workshop_dfm",
              input: isRf
                ? { project_path: "/projects/radio-node" }
                : {
                    project_path: "/projects/radio-node",
                    workshop_path: "examples/workshops/starter-lab.yaml",
                  },
            },
          ],
          finishReason: "tool-calls",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }

      return {
        text: isRf ? "RF link margin +10 dB." : "Workshop DFM passed.",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };

  const loop = new PersistentAgentLoop({
    threads,
    backend,
    rpc,
    modelAdapter,
    resolveModel: () => new MockLanguageModelV3({}) as LanguageModel,
    allowMethods: [
      "eng_inspect",
      "eng_validate",
      "eng_write_source",
      "eng_build",
      "eng_run",
      "eng_cad_mcp_call_tool",
      "eng_evaluate_workshop",
    ],
    chiefEngineer: true,
  });

  const run = await loop.run({
    workspaceId: "ws-parallel",
    projectPath: "/projects/radio-node",
    prompt: "Run RF and DFM analysis in parallel.",
  });

  assert.equal(run.status, "completed");
  assert.equal(run.output, "Both specialists completed in parallel.");

  // Strict orchestrator boundary: Chief Engineer does NOT receive direct execution tools.
  assert.ok(chiefToolNames.includes("project_inspect"));
  assert.ok(chiefToolNames.includes("project_validate"));
  assert.ok(chiefToolNames.includes(DELEGATE_SPECIALIST_TOOL));
  assert.ok(!chiefToolNames.includes("project_write_source"));
  assert.ok(!chiefToolNames.includes("cad_build"));
  assert.ok(!chiefToolNames.includes("solver_run"));
  assert.ok(!chiefToolNames.includes("cad_call_tool"));
  assert.ok(!chiefToolNames.includes("eng_evaluate_workshop"));

  // Live specialist sub-steps were streamed onto the parent thread with parentToolCallId.
  const snapshot = await threads.resume({ threadId: run.threadId });
  const stepEvents = snapshot.events.filter(
    (ev) => ev.type === "agent.specialist.step",
  );
  assert.ok(
    stepEvents.some(
      (ev) =>
        ev.data?.parentToolCallId === "tc-par-rf" &&
        ev.data?.toolName === "solver_rf_network" &&
        ev.data?.status === "completed",
    ),
  );
  assert.ok(
    stepEvents.some(
      (ev) =>
        ev.data?.parentToolCallId === "tc-par-dfm" &&
        ev.data?.toolName === "solver_workshop_dfm" &&
        ev.data?.status === "completed",
    ),
  );

  // Direct messaging a delegated specialist thread runs AS that specialist (with its tools & instructions), not Chief Engineer.
  const rfStarted = snapshot.events.find(
    (ev) =>
      ev.type === "agent.specialist.started" &&
      ev.data?.parentToolCallId === "tc-par-rf" &&
      typeof ev.data?.childThreadId === "string",
  );
  const rfThreadId = rfStarted?.data?.childThreadId as string | undefined;
  assert.ok(rfThreadId, "expected childThreadId on agent.specialist.started");

  const directRun = await loop.run({
    threadId: rfThreadId!,
    workspaceId: "ws-parallel",
    projectPath: "/projects/radio-node",
    prompt: "Check 5 GHz harmonic margin directly.",
  });
  assert.equal(directRun.status, "completed");
  assert.equal(directRun.threadId, rfThreadId);
  assert.equal(directRun.output, "RF link margin +10 dB.");
});

test("electronics solver tools expose typed parameter schemas matching Python adapters", () => {
  const defs = engineeringToolDefinitions(["eng_run"], {
    allowSolvers: [
      "pcb_design",
      "pcb_dfm",
      "circuit_sim",
      "wiring_harness",
      "rf_network",
      "electromagnetics",
      "antenna_analysis",
    ],
  });
  const byName = new Map(defs.map((d) => [d.name, d]));

  const pcbParams = (
    byName.get("solver_pcb_design")!.inputSchema.properties as Record<string, any>
  ).parameters;
  assert.ok(pcbParams.properties.schematic);
  assert.ok(pcbParams.properties.pcb);
  assert.ok(pcbParams.properties.tasks);
  assert.ok(pcbParams.properties.max_diagnostics);
  assert.equal(pcbParams.properties.board_path, undefined);

  const spiceParams = (
    byName.get("solver_circuit_sim")!.inputSchema.properties as Record<string, any>
  ).parameters;
  assert.ok(spiceParams.properties.netlist);
  assert.ok(spiceParams.properties.netlist_content);
  assert.ok(spiceParams.properties.engine);
  assert.ok(spiceParams.properties.circuit_parameters);
  assert.equal(spiceParams.properties.netlist_path, undefined);

  const dfmParams = (
    byName.get("solver_pcb_dfm")!.inputSchema.properties as Record<string, any>
  ).parameters;
  assert.ok(dfmParams.properties.schematic);
  assert.ok(dfmParams.properties.pcb);
  assert.ok(dfmParams.properties.max_diagnostics);

  const harnessParams = (
    byName.get("solver_wiring_harness")!.inputSchema.properties as Record<string, any>
  ).parameters;
  assert.ok(harnessParams.properties.harness);
  assert.ok(harnessParams.properties.harness_content);
  assert.ok(harnessParams.properties.schematic);
  assert.ok(harnessParams.properties.max_voltage_drop_pct);
});
