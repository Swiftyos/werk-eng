import assert from "node:assert/strict";
import test from "node:test";
import { ENGINEERING_METHODS } from "@engbench/protocol";
import {
  DELEGATE_SPECIALIST_TOOL,
  ENGINEERING_SPECIALISTS,
  LEGACY_DELEGATE_SPECIALIST_TOOL,
  SOLVER_ADAPTER_IDS,
  TOOL_OUTPUT_JSON_GET_TOOL,
  TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
  TOOL_OUTPUT_READ_LINES_TOOL,
  engineeringToolDefinitions,
  expandSolverToolInput,
  extractAgentViewArgs,
  isSpecialistDelegateTool,
  isToolOutputTool,
  methodForToolName,
  optimizeEngineeringToolResponse,
  resolveToolOutputToolName,
  solverAdapterForToolName,
  solverToolName,
  specialistToolNames,
  toolNameForMethod,
  validateToolInput,
} from "../src/agent/index.ts";

test("all agent tools follow <domain>_<tool> naming and support legacy aliases", () => {
  const defs = engineeringToolDefinitions([...ENGINEERING_METHODS]);
  const seen = new Set<string>();

  for (const method of ENGINEERING_METHODS) {
    const name = toolNameForMethod(method);
    assert.match(name, /^[a-z]+_[a-z][a-z0-9_]*$/);
    assert.ok(!name.startsWith("eng_"), `${name} should use a domain prefix`);
    assert.ok(!seen.has(name), `duplicate tool name: ${name}`);
    seen.add(name);

    assert.equal(methodForToolName(name), method);
    assert.equal(methodForToolName(method), method);
    assert.ok(defs.some((d) => d.name === name && d.method === method));
  }

  assert.equal(DELEGATE_SPECIALIST_TOOL, "specialist_delegate");
  assert.equal(isSpecialistDelegateTool(DELEGATE_SPECIALIST_TOOL), true);
  assert.equal(isSpecialistDelegateTool(LEGACY_DELEGATE_SPECIALIST_TOOL), true);

  assert.equal(TOOL_OUTPUT_READ_LINES_TOOL, "output_read_lines");
  assert.equal(TOOL_OUTPUT_JSON_STRUCTURE_TOOL, "output_json_structure");
  assert.equal(TOOL_OUTPUT_JSON_GET_TOOL, "output_json_get");
  for (const name of [
    TOOL_OUTPUT_READ_LINES_TOOL,
    TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
    TOOL_OUTPUT_JSON_GET_TOOL,
  ]) {
    assert.equal(isToolOutputTool(name), true);
  }
  assert.equal(resolveToolOutputToolName("tool_output_read_lines"), TOOL_OUTPUT_READ_LINES_TOOL);
  assert.equal(resolveToolOutputToolName("tool_output_json_structure"), TOOL_OUTPUT_JSON_STRUCTURE_TOOL);
  assert.equal(resolveToolOutputToolName("tool_output_json_get"), TOOL_OUTPUT_JSON_GET_TOOL);
});

test("general agent uses single solver_run with 21-adapter enum while specialists get scoped solver_<adapter> tools", () => {
  // General agent mode (no allowSolvers): single solver_run tool with 21-adapter enum.
  const generalDefs = engineeringToolDefinitions(["eng_inspect", "eng_run"]);
  assert.deepEqual(
    generalDefs.map((d) => d.name),
    ["project_inspect", "solver_run"],
  );
  const solverRun = generalDefs.find((d) => d.name === "solver_run")!;
  const adapterSchema = (
    solverRun.inputSchema.properties as Record<string, Record<string, unknown>>
  ).adapter;
  assert.deepEqual(adapterSchema.enum, [...SOLVER_ADAPTER_IDS]);
  assert.equal((adapterSchema.enum as string[]).length, 21);

  // Specialist mode (with allowSolvers): replaces solver_run with typed per-solver tools.
  const specialistDefs = engineeringToolDefinitions(["eng_inspect", "eng_run"], {
    allowSolvers: ["rf_network", "workshop_dfm"],
  });
  assert.deepEqual(
    specialistDefs.map((d) => d.name),
    ["project_inspect", "solver_rf_network", "solver_workshop_dfm"],
  );
  const rfDef = specialistDefs.find((d) => d.name === "solver_rf_network")!;
  assert.equal(rfDef.method, "eng_run");
  assert.equal(rfDef.solverAdapter, "rf_network");
  assert.equal(methodForToolName("solver_rf_network"), "eng_run");
  assert.equal(solverAdapterForToolName("solver_rf_network"), "rf_network");
  assert.equal(solverAdapterForToolName("solver_run"), undefined);
  assert.equal(solverToolName("rf_network"), "solver_rf_network");
  assert.deepEqual(
    expandSolverToolInput("solver_rf_network", { project_path: "/proj" }),
    { project_path: "/proj", adapter: "rf_network" },
  );

  // solver_workshop_dfm requires workshop_path; solver_rf_network does not.
  const dfmDef = specialistDefs.find((d) => d.name === "solver_workshop_dfm")!;
  assert.match(
    validateToolInput({ project_path: "/proj" }, dfmDef.inputSchema) ?? "",
    /workshop_path/,
  );
  assert.equal(
    validateToolInput(
      { project_path: "/proj", workshop_path: "workshop.yaml" },
      dfmDef.inputSchema,
    ),
    undefined,
  );
  assert.equal(
    validateToolInput({ project_path: "/proj" }, rfDef.inputSchema),
    undefined,
  );

  // Every built-in specialist has scoped allowSolvers and expands cleanly without solver_run.
  for (const spec of ENGINEERING_SPECIALISTS) {
    assert.ok(
      spec.allowSolvers && spec.allowSolvers.length > 0,
      `${spec.id} should declare allowSolvers`,
    );
    const names = specialistToolNames(spec);
    assert.ok(!names.includes("solver_run"), `${spec.id} should not expose generic solver_run`);
    for (const adapter of spec.allowSolvers) {
      assert.ok(names.includes(`solver_${adapter}`));
    }
  }
});

test("extractAgentViewArgs separates agent-only view filters from RPC args", () => {
  const { rpcInput, viewArgs } = extractAgentViewArgs("eng_inspect", {
    project_path: "/proj",
    section: "runs",
    run_limit: 5,
  });
  assert.deepEqual(rpcInput, { project_path: "/proj" });
  assert.deepEqual(viewArgs, { section: "runs", run_limit: 5 });

  const cad = extractAgentViewArgs("eng_cad_mcp_list_tools", {
    project_path: "/proj",
    tool_name: "create_box",
  });
  assert.deepEqual(cad.rpcInput, { project_path: "/proj" });
  assert.deepEqual(cad.viewArgs, { tool_name: "create_box" });
});

test("optimizeEngineeringToolResponse dramatically compacts eng_inspect by default and supports section drill-down", () => {
  const bigInspect = {
    project_path: "/projects/drone",
    spine_hash: "abc1234567890def",
    spine: {
      name: "quadcopter",
      version: "1.0.0",
      root: {
        id: "root",
        kind: "assembly",
        name: "Quadcopter",
        parameters: { wheelbase: { value: 250, unit: "mm" } },
        requirements: [
          { id: "req-mass", description: "Mass under 1kg", metric: "mass_kg", target: { value: 1, unit: "kg" } },
        ],
        children: Array.from({ length: 12 }, (_, i) => ({
          id: `part-${i}`,
          kind: "part",
          name: `Part ${i}`,
          parameters: { p1: { value: i, unit: "mm" }, p2: { value: i * 2, unit: "mm" } },
          geometry: { source: `scripts/part_${i}.py` },
        })),
      },
    },
    validation: {
      valid: true,
      errors: [],
      warnings: [{ code: "W1", message: "minor warning" }],
    },
    runs: Array.from({ length: 50 }, (_, i) => ({
      run_id: `run-${String(i).padStart(3, "0")}`,
      adapter: "geometry_check",
      status: i === 49 ? "pass" : "fail",
      stale: i < 49,
      created_at: `2026-12-30T10:${String(i).padStart(2, "0")}:00Z`,
      metrics: Object.fromEntries(
        Array.from({ length: 30 }, (_, j) => [`metric_${j}`, { value: j * 1.5, unit: "mm" }]),
      ),
      requirement_results: [
        { requirement_id: "req-mass", status: i === 49 ? "pass" : "fail", actual: { value: 0.9, unit: "kg" } },
      ],
      outputs: { log: "x".repeat(4000) },
    })),
    artifacts: Array.from({ length: 40 }, (_, i) => ({
      path: `artifacts/part_${i}.step`,
      kind: "step",
      size_bytes: 12345,
      sha256: "a".repeat(64),
    })),
  };

  const rawBytes = JSON.stringify(bigInspect).length;
  const compact = optimizeEngineeringToolResponse("eng_inspect", bigInspect) as Record<string, unknown>;
  const compactBytes = JSON.stringify(compact).length;

  assert.ok(rawBytes > 200_000, `expected large raw payload, got ${rawBytes}`);
  assert.ok(compactBytes < 8_000, `expected compact summary under 8KB, got ${compactBytes}`);
  assert.equal((compact.runs as Record<string, unknown>).total, 50);
  assert.ok(((compact.runs as Record<string, unknown>).recent as unknown[]).length <= 8);

  const runsView = optimizeEngineeringToolResponse("eng_inspect", bigInspect, {
    section: "runs",
    run_limit: 3,
  }) as Record<string, unknown>;
  assert.equal(runsView.total_runs, 50);
  assert.equal((runsView.runs as unknown[]).length, 3);
});

test("optimizeEngineeringToolResponse compacts cad_list_tools and returns full schema for a requested tool_name", () => {
  const rawTools = {
    project_path: "/projects/drone",
    tools: Array.from({ length: 40 }, (_, i) => ({
      name: `cad_op_${i}`,
      description: `Detailed multi-sentence CAD operation ${i}. `.repeat(15),
      inputSchema: {
        type: "object",
        required: ["width", "height"],
        properties: {
          width: { type: "number", description: "Width in mm. ".repeat(10) },
          height: { type: "number", description: "Height in mm. ".repeat(10) },
          depth: { type: "number", description: "Depth in mm. ".repeat(10) },
        },
      },
    })),
  };

  const rawBytes = JSON.stringify(rawTools).length;
  const compact = optimizeEngineeringToolResponse("eng_cad_mcp_list_tools", rawTools) as Record<string, unknown>;
  const compactBytes = JSON.stringify(compact).length;

  assert.ok(rawBytes > 40_000);
  assert.ok(compactBytes < 10_000, `expected compact tool index under 10KB, got ${compactBytes}`);
  assert.equal(compact.total_tools, 40);

  const single = optimizeEngineeringToolResponse("eng_cad_mcp_list_tools", rawTools, {
    tool_name: "cad_op_7",
  }) as Record<string, unknown>;
  assert.equal((single.tool as Record<string, unknown>).name, "cad_op_7");
  assert.ok((single.tool as Record<string, unknown>).inputSchema);
});

test("optimizeEngineeringToolResponse strips rust debug dumps from solver_probe_adapters and omits echoed spine from spine_update_node", () => {
  const rawProbe = {
    adapters: Array.from({ length: 10 }, (_, i) => ({
      name: `adapter_${i}`,
      available: i % 2 === 0,
      backend: "python",
      rust: { manifest: "x".repeat(3000), huge_dump: Array.from({ length: 50 }, (_, j) => `item_${j}`) },
      rust_capabilities: { schema_v2: "y".repeat(3000) },
    })),
  };

  const compactProbe = optimizeEngineeringToolResponse("eng_probe_adapters", rawProbe) as Record<string, unknown>;
  assert.ok(JSON.stringify(compactProbe).length < 4_000);
  assert.equal((compactProbe.adapters as unknown[]).length, 10);

  const rawUpdate = {
    project_path: "/projects/drone",
    spine_hash: "new-hash-123",
    validation: { valid: true, errors: [], warnings: [] },
    spine: {
      root: {
        id: "root",
        kind: "assembly",
        children: [{ id: "part-1", kind: "part", parameters: { width: { value: 50, unit: "mm" } } }],
        huge: "z".repeat(20_000),
      },
    },
    runs: Array.from({ length: 10 }, (_, i) => ({ run_id: `r${i}`, blob: "w".repeat(1000) })),
  };
  const compactUpdate = optimizeEngineeringToolResponse("eng_update_node", rawUpdate, {
    node_id: "part-1",
  }) as Record<string, unknown>;
  assert.equal(compactUpdate.updated_node_id, "part-1");
  assert.equal(compactUpdate.spine, undefined);
  assert.equal(compactUpdate.runs, undefined);
  assert.ok(JSON.stringify(compactUpdate).length < 1_000);
});
