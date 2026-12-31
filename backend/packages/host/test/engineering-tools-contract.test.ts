import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGINEERING_METHODS,
  type EngineeringMethod,
} from "@engbench/protocol";
import {
  engineeringToolDefinitions,
  toolNameForMethod,
  validateToolInput,
} from "../src/agent/index.ts";

const VALID_INPUTS = {
  eng_create_project: {
    project_path: "/project",
    name: "Example",
    description: null,
  },
  eng_write_source: {
    project_path: "/project",
    path: "scripts/build.py",
    content: "def build():\n    return {}\n",
    expected_sha256: null,
  },
  eng_inspect: { project_path: "/project" },
  eng_validate: { project_path: "/project" },
  eng_build: { project_path: "/project" },
  eng_run: {
    project_path: "/project",
    adapter: "geometry_check",
    workshop_path: null,
    backend: "docker",
    parameters: { timeout_seconds: 30 },
    force_build: true,
  },
  eng_get_run: { project_path: "/project", run_id: "run-1" },
  eng_update_node: {
    project_path: "/project",
    node_id: "root",
    patch: { metadata: { reviewed: true } },
  },
  eng_list_adapters: { project_path: null },
  eng_probe_adapters: { project_path: null, backend: "native" },
  eng_validate_workshop: { workshop_path: "/workshop.yaml" },
  eng_evaluate_workshop: {
    project_path: "/project",
    workshop_path: "/workshop.yaml",
    build: false,
  },
  eng_generate_traveler: {
    project_path: "/project",
    workshop_path: "/workshop.yaml",
    node_ids: ["root"],
  },
  eng_ingest_traveler_readings: {
    project_path: "/project",
    traveler_id: "traveler-1",
    workshop_path: null,
    update_spine: false,
    readings: [
      {
        step_id: "step-1",
        value: { value: 12.5, unit: "mm" },
        passed_manual_check: null,
        skipped: false,
        notes: null,
        measured_at: "2026-12-27T12:34:56Z",
      },
      {
        step_id: "step-2",
        value: null,
        passed_manual_check: false,
        skipped: true,
        notes: "Operator rejected the measurement",
        measured_at: "2026-12-27T12:35:56+00:00",
      },
    ],
  },
  eng_execute_hardware: {
    project_path: "/project",
    workshop_path: "/workshop.yaml",
    equipment_id: "instrument-1",
    operation: "measure",
    parameters: { channel: 1 },
  },
  eng_list_hardware_drivers: { project_path: "/project" },
  eng_cad_mcp_list_tools: { project_path: "/project" },
  eng_cad_mcp_call_tool: {
    project_path: "/project",
    tool_name: "call_command",
    arguments: { id: "solid.box", params: {} },
  },
} satisfies Record<EngineeringMethod, Record<string, unknown>>;

function schemaFor(method: EngineeringMethod): Record<string, unknown> {
  const [definition] = engineeringToolDefinitions([method]);
  assert.ok(definition, "Missing definition for " + method);
  return definition.inputSchema;
}

function assertValid(
  method: EngineeringMethod,
  input: Record<string, unknown>,
): void {
  const error = validateToolInput(input, schemaFor(method));
  assert.equal(
    error,
    undefined,
    method + " rejected valid MCP input: " + String(error),
  );
}

function assertInvalid(
  method: EngineeringMethod,
  input: Record<string, unknown>,
): string {
  const error = validateToolInput(input, schemaFor(method));
  assert.ok(error, method + " accepted invalid input");
  return error;
}

test("every ENGINEERING_METHODS entry has a complete tool definition", () => {
  const definitions = engineeringToolDefinitions(ENGINEERING_METHODS);
  assert.deepEqual(
    definitions.map((definition) => definition.method),
    [...ENGINEERING_METHODS],
  );
  assert.deepEqual(
    definitions.map((definition) => definition.name),
    ENGINEERING_METHODS.map((method) => toolNameForMethod(method)),
  );
  for (const definition of definitions) {
    assert.match(
      definition.name,
      /^[a-z]+_[a-z][a-z0-9_]*$/,
      definition.name + " must follow <domain>_<tool> naming",
    );
  }
  for (const definition of definitions) {
    assert.ok(
      definition.description.length > 0,
      definition.name + " needs a description",
    );
    assert.equal(definition.inputSchema.type, "object", definition.name);
    assert.equal(
      definition.inputSchema.additionalProperties,
      false,
      definition.name,
    );
    assert.equal(typeof definition.readOnly, "boolean", definition.name);
  }
});

test("valid FastMCP arguments validate for every engineering method", () => {
  for (const method of ENGINEERING_METHODS) {
    assertValid(method, VALID_INPUTS[method]);
  }
});

test("FastMCP defaulted and nullable arguments may be omitted or explicit null", () => {
  const hardwareRequired = {
    project_path: "/project",
    workshop_path: "/workshop.yaml",
    equipment_id: "instrument-1",
    operation: "measure",
  };
  const travelerRequired = {
    project_path: "/project",
    workshop_path: "/workshop.yaml",
  };
  const cases: Array<{
    method: EngineeringMethod;
    input: Record<string, unknown>;
  }> = [
    { method: "eng_run", input: { project_path: "/project" } },
    {
      method: "eng_run",
      input: {
        project_path: "/project",
        workshop_path: "/workshop.yaml",
        parameters: null,
      },
    },
    { method: "eng_list_adapters", input: {} },
    { method: "eng_list_adapters", input: { project_path: "/project" } },
    { method: "eng_probe_adapters", input: {} },
    { method: "eng_generate_traveler", input: travelerRequired },
    {
      method: "eng_generate_traveler",
      input: { ...travelerRequired, node_ids: null },
    },
    {
      method: "eng_generate_traveler",
      input: { ...travelerRequired, node_ids: [] },
    },
    {
      method: "eng_ingest_traveler_readings",
      input: {
        project_path: "/project",
        traveler_id: "traveler-1",
        readings: [{ step_id: "step-1" }],
      },
    },
    {
      method: "eng_ingest_traveler_readings",
      input: {
        project_path: "/project",
        traveler_id: "traveler-1",
        workshop_path: "/workshop.yaml",
        update_spine: true,
        readings: [
          {
            step_id: "step-1",
            value: null,
            passed_manual_check: null,
            notes: null,
          },
        ],
      },
    },
    { method: "eng_execute_hardware", input: hardwareRequired },
    {
      method: "eng_execute_hardware",
      input: { ...hardwareRequired, parameters: null },
    },
  ];
  for (const { method, input } of cases) assertValid(method, input);
});

test("eng_run force_build accepts booleans and rejects wrong types", () => {
  for (const forceBuild of [true, false]) {
    assertValid("eng_run", {
      project_path: "/project",
      force_build: forceBuild,
    });
  }
  for (const forceBuild of ["true", 1, 0, null, {}, []]) {
    const error = assertInvalid("eng_run", {
      project_path: "/project",
      force_build: forceBuild,
    });
    assert.match(error, /input\.force_build must be boolean\./);
  }
});

test("unknown top-level arguments fail for every engineering method", () => {
  for (const method of ENGINEERING_METHODS) {
    const error = assertInvalid(method, {
      ...VALID_INPUTS[method],
      unknown_argument: true,
    });
    assert.match(error, /input\.unknown_argument/, method);
  }
});

test("traveler reading fields retain their types and reject unknown fields", () => {
  const base = {
    project_path: "/project",
    traveler_id: "traveler-1",
  };
  const cases: Array<{ input: Record<string, unknown>; pattern: RegExp }> = [
    {
      input: { ...base, update_spine: null, readings: [{ step_id: "step-1" }] },
      pattern: /input\.update_spine/,
    },
    {
      input: { ...base, readings: [{ step_id: "step-1", measured_at: null }] },
      pattern: /input\.readings\[0\]\.measured_at/,
    },
    {
      input: { ...base, readings: [{ step_id: "step-1", value: 12.5 }] },
      pattern: /input\.readings\[0\]\.value/,
    },
    {
      input: { ...base, readings: [{ step_id: "step-1", unexpected: true }] },
      pattern: /input\.readings\[0\]\.unexpected/,
    },
  ];
  for (const { input, pattern } of cases) {
    assert.match(assertInvalid("eng_ingest_traveler_readings", input), pattern);
  }
  assert.match(
    assertInvalid("eng_run", { project_path: "/project", parameters: [] }),
    /input\.parameters/,
  );
  assert.match(
    assertInvalid("eng_generate_traveler", {
      project_path: "/project",
      workshop_path: "/workshop.yaml",
      node_ids: "root",
    }),
    /input\.node_ids/,
  );
});

test("caller or model supplied hardware approval is always forbidden", () => {
  const schema = schemaFor("eng_execute_hardware");
  const properties = schema.properties as Record<string, unknown>;
  assert.equal("approval" in properties, false);
  const base = {
    project_path: "/project",
    workshop_path: "/workshop.yaml",
    equipment_id: "instrument-1",
    operation: "enable_output",
  };
  for (const approval of [
    { approved: true, approver: "model", reason: "forged" },
    null,
  ]) {
    const error = assertInvalid("eng_execute_hardware", { ...base, approval });
    assert.match(error, /input\.approval/);
  }
});
