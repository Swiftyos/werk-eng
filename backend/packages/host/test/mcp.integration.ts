import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ENGINEERING_METHODS, type SolverResult } from "@engbench/protocol";
import type { LanguageModel } from "ai";
import {
  createEngineeringHost,
  type ModelAdapter,
  type ModelStep,
} from "../src/index.ts";

test(
  "host initializes a real MCP stdio server and calls typed tools",
  { timeout: 30_000 },
  async () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const temporaryDirectory = await mkdtemp(
      path.join(tmpdir(), "engbench-mcp-"),
    );
    const mujocoProject = path.join(temporaryDirectory, "mujoco_pendulum");
    await cp(path.join(root, "examples/mujoco_pendulum"), mujocoProject, {
      recursive: true,
    });
    const approvedMethods: string[] = [];
    const host = createEngineeringHost({
      cwd: root,
      ports: {
        approvals: {
          authorize: async (action) => {
            approvedMethods.push(action.method);
            return true;
          },
        },
      },
    });
    try {
      const projectPath = path.join(root, "examples/bracket_assembly");
      const report = await host.controller.validate(projectPath);
      assert.equal(report.valid, true);
      assert.equal(report.node_count, 3);
      const adapters = await host.controller.listAdapters(projectPath);
      assert.ok(adapters.adapters.includes("geometry_check"));
      assert.ok(adapters.adapters.includes("mujoco"));
      assert.ok(adapters.adapters.includes("workshop_dfm"));
      const wsReport = await host.controller.validateWorkshop(
        path.join(root, "examples/workshops/starter-lab.yaml"),
      );
      assert.equal(wsReport.valid, true);
      assert.equal(wsReport.workshop_id, "starter-lab");
      const drivers = await host.controller.listHardwareDrivers(projectPath);
      assert.ok(drivers.drivers.some((d) => d.name === "scpi"));
      assert.ok(drivers.drivers.some((d) => d.name === "serial_psu"));
      const dynamics = await host.rpc.request<SolverResult>("eng_run", {
        project_path: mujocoProject,
        adapter: "mujoco",
      });
      assert.equal(dynamics.status, "succeeded");
      assert.equal(dynamics.build_run_id, null);
      assert.equal(dynamics.verification_status, "pass");
      assert.deepEqual(approvedMethods, ["eng_run"]);
    } finally {
      try {
        await host.close();
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
    }
  },
);

test(
  "due bot routine uses real stdio MCP with trusted workspace scope",
  { timeout: 30_000 },
  async () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const dataDir = await mkdtemp(path.join(tmpdir(), "engbench-bot-mcp-"));
    const model = {
      modelId: "bot-mcp-test",
      specificationVersion: "v3",
      doGenerate: async () => {
        throw new Error("custom adapter is used");
      },
    } as unknown as LanguageModel;
    const toolLists: string[][] = [];
    let generate = 0;
    const modelAdapter: ModelAdapter = {
      async generate(input): Promise<ModelStep> {
        toolLists.push(input.tools.map((tool) => tool.name));
        generate++;
        return generate === 1
          ? {
              text: "",
              toolCalls: [
                { toolCallId: "inspect", toolName: "eng_inspect", input: {} },
              ],
              finishReason: "tool-calls",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            }
          : {
              text: "Bot inspected the design",
              toolCalls: [],
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
      },
    };
    const host = createEngineeringHost({
      cwd: root,
      fileRuntime: {
        dataDir,
        now: () => 1_000,
        resolveModel: () => model,
        modelAdapter,
        botLoop: { autoStart: false },
      },
    });
    try {
      assert.ok(host.runtime?.botLoop);
      const projectPath = path.join(root, "examples/bracket_assembly");
      const workspace = await host.runtime.workspace.open(projectPath);
      const thread = await host.runtime.threads.start({
        workspaceId: workspace.id,
        projectPath,
        title: "Design bot",
        prompt: "initial",
      });
      const bot = await host.runtime.bots.save({
        name: "Designer",
        job: "Inspect and design the project.",
        workspaceId: workspace.id,
        threadId: thread.id,
        routines: [
          {
            id: "inspect-design",
            prompt: "Inspect the current design.",
            schedule: { kind: "once", at: 1_000 },
            enabled: true,
          },
        ],
        triggers: [],
      });
      const outcomes = await host.runtime.botLoop.runDue({ now: 1_000 });
      assert.equal(outcomes[0]?.status, "acknowledged", outcomes[0]?.error);
      const runs = await host.runtime.agent!.listRuns(thread.id);
      assert.equal(runs.length, 1);
      assert.equal(runs[0]!.status, "completed", runs[0]!.error);
      assert.equal(runs[0]!.projectPath, workspace.root);
      assert.equal(outcomes[0]?.runId, runs[0]!.runId);
      assert.ok(toolLists.length >= 2);
      for (const tools of toolLists)
        assert.deepEqual(tools, [...ENGINEERING_METHODS]);
      const history = await host.runtime.threads.resume({
        threadId: thread.id,
      });
      const tool = history.messages.find(
        (message) => message.toolResult?.callId === "inspect",
      );
      assert.equal(tool?.toolResult?.ok, true, tool?.toolResult?.error);
      assert.equal((await host.runtime.bots.get(bot.id))?.routines.length, 0);
    } finally {
      await host.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);
