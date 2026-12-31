import {
  WRITE_METHODS,
  authorizeEngineeringAction,
  shouldAutoApproveCadMcp,
  type ApprovalAction,
  type DetailedApprovalPort,
} from "@engbench/core";
import {
  ENGINEERING_METHODS,
  type CadMcpApprovalPolicy,
  type EngineeringMethod,
  type EngineeringRpc,
} from "@engbench/protocol";
import type {
  EngineeringToolDefinition,
  EngineeringToolExecutor,
} from "./types";

/**
 * Normalized `<domain>_<tool>` agent tool name for every wire `EngineeringMethod`.
 * Wire RPC / MCP methods remain `eng_*` for protocol stability; LLM agents see
 * domain-prefixed names with concise schemas and token-optimized responses.
 */
export const ENGINEERING_TOOL_NAME_BY_METHOD = {
  eng_create_project: "project_create",
  eng_inspect: "project_inspect",
  eng_validate: "project_validate",
  eng_write_source: "project_write_source",
  eng_update_node: "spine_update_node",
  eng_build: "cad_build",
  eng_cad_mcp_list_tools: "cad_list_tools",
  eng_cad_mcp_call_tool: "cad_call_tool",
  eng_run: "solver_run",
  eng_get_run: "solver_get_run",
  eng_list_adapters: "solver_list_adapters",
  eng_probe_adapters: "solver_probe_adapters",
  eng_validate_workshop: "workshop_validate",
  eng_evaluate_workshop: "workshop_evaluate",
  eng_generate_traveler: "workshop_generate_traveler",
  eng_ingest_traveler_readings: "workshop_ingest_readings",
  eng_list_hardware_drivers: "hardware_list_drivers",
  eng_execute_hardware: "hardware_execute",
} as const satisfies Record<EngineeringMethod, string>;

/**
 * Canonical 21 functional solver adapter IDs registered in eng_core (docs/adapters.md).
 * Exposed as an enum on the general agent's `solver_run` tool and as scoped
 * `solver_<adapter>` tools for specialist bots.
 */
export const SOLVER_ADAPTER_IDS = [
  "geometry_check",
  "robotics_sim",
  "workshop_dfm",
  "geometric_dfm",
  "feature_based_dfm",
  "fdm_dfm",
  "meshing",
  "modeling",
  "structural_analysis",
  "multiphysics",
  "cfd",
  "aerodynamics",
  "pcb_design",
  "pcb_dfm",
  "circuit_sim",
  "wiring_harness",
  "rf_network",
  "electromagnetics",
  "antenna_analysis",
  "materials",
  "standard_parts",
  "mdo",
] as const;

export type SolverAdapterId = (typeof SOLVER_ADAPTER_IDS)[number];

export type SolverToolName = `solver_${SolverAdapterId}`;

export type MethodToolName =
  (typeof ENGINEERING_TOOL_NAME_BY_METHOD)[EngineeringMethod];

export type EngineeringToolName = MethodToolName | SolverToolName;

export const ENGINEERING_TOOL_NAMES = Object.values(
  ENGINEERING_TOOL_NAME_BY_METHOD,
) as readonly MethodToolName[];

export const SOLVER_TOOL_NAMES = SOLVER_ADAPTER_IDS.map(
  (id) => `solver_${id}` as SolverToolName,
) as readonly SolverToolName[];

const SOLVER_ADAPTER_BY_TOOL_NAME = new Map<string, SolverAdapterId>(
  SOLVER_ADAPTER_IDS.map((id) => [`solver_${id}`, id]),
);

export function solverToolName(adapter: SolverAdapterId): SolverToolName {
  return `solver_${adapter}`;
}

export function solverAdapterForToolName(
  toolName: string,
): SolverAdapterId | undefined {
  return SOLVER_ADAPTER_BY_TOOL_NAME.get(toolName);
}

const METHOD_BY_TOOL_NAME = new Map<string, EngineeringMethod>(
  (
    Object.entries(ENGINEERING_TOOL_NAME_BY_METHOD) as Array<
      [EngineeringMethod, MethodToolName]
    >
  ).flatMap(([method, toolName]) => [
    [toolName, method],
    [method, method], // accept legacy eng_* alias during resumed threads
  ]),
);

export function toolNameForMethod(method: EngineeringMethod): MethodToolName {
  return ENGINEERING_TOOL_NAME_BY_METHOD[method];
}

export function methodForToolName(
  toolName: string,
): EngineeringMethod | undefined {
  if (SOLVER_ADAPTER_BY_TOOL_NAME.has(toolName)) return "eng_run";
  return METHOD_BY_TOOL_NAME.get(toolName);
}

/**
 * For per-solver tools (`solver_<adapter>`), inject the bound `adapter` field
 * before dispatching to the underlying `eng_run` RPC method.
 */
export function expandSolverToolInput(
  toolName: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const adapter = solverAdapterForToolName(toolName);
  if (!adapter) return input;
  return { ...input, adapter };
}

/**
 * Agent-only view/filter arguments stripped before dispatching to EngineeringRpc
 * and passed to the response optimizer instead.
 */
const AGENT_VIEW_ARG_KEYS: Partial<Record<EngineeringMethod, readonly string[]>> = {
  eng_inspect: ["section", "node_id", "run_limit"],
  eng_cad_mcp_list_tools: ["tool_name", "filter"],
  eng_probe_adapters: ["adapter", "available_only"],
};

export function extractAgentViewArgs(
  method: EngineeringMethod,
  input: Record<string, unknown>,
): { rpcInput: Record<string, unknown>; viewArgs: Record<string, unknown> } {
  const viewKeys = AGENT_VIEW_ARG_KEYS[method];
  if (!viewKeys || viewKeys.length === 0) {
    return { rpcInput: input, viewArgs: {} };
  }
  const viewKeySet = new Set(viewKeys);
  const rpcInput: Record<string, unknown> = {};
  const viewArgs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (viewKeySet.has(key)) {
      if (value !== undefined && value !== null) {
        viewArgs[key] = value;
      }
    } else {
      rpcInput[key] = value;
    }
  }
  return { rpcInput, viewArgs };
}

const PROJECT_PATH = {
  type: "string",
  minLength: 1,
  description:
    "Canonical project directory path (auto-filled from the run scope when omitted).",
} as const;
const NULLABLE_PROJECT_PATH = {
  type: ["string", "null"],
  minLength: 1,
  description: "Optional project directory path (or null for global scope).",
} as const;
const WORKSHOP_PATH = {
  type: "string",
  minLength: 1,
  description:
    "Path to a portable workshop.yaml capability profile (e.g. examples/workshops/starter-lab.yaml).",
} as const;
const NULLABLE_WORKSHOP_PATH = {
  type: ["string", "null"],
  minLength: 1,
  description:
    "Optional path to workshop.yaml (required when running workshop_dfm).",
} as const;
const STRING = { type: "string", minLength: 1 } as const;
const OBJECT = { type: "object", additionalProperties: true } as const;
const NULLABLE_OBJECT = {
  type: ["object", "null"],
  additionalProperties: true,
} as const;
const BACKEND = {
  type: "string",
  enum: ["auto", "native", "docker"],
  description: "Execution backend: 'auto' (default), 'native', or 'docker'.",
} as const;

type Schema = Record<string, unknown>;

function objectSchema(
  properties: Record<string, unknown>,
  required: readonly string[],
): Schema {
  return {
    type: "object",
    properties,
    required: [...required],
    additionalProperties: false,
  };
}

const SCHEMAS: Record<EngineeringMethod, Schema> = {
  eng_create_project: objectSchema(
    {
      project_path: PROJECT_PATH,
      name: { ...STRING, description: "Human-readable project name." },
      description: {
        type: ["string", "null"],
        description: "Optional short project summary.",
      },
    },
    ["project_path", "name"],
  ),
  eng_write_source: objectSchema(
    {
      project_path: PROJECT_PATH,
      path: {
        ...STRING,
        description:
          "Project-relative Python file path under scripts/ (must start with 'scripts/' and end with '.py').",
      },
      content: {
        type: "string",
        description: "Complete UTF-8 Python source content to write.",
      },
      expected_sha256: {
        type: ["string", "null"],
        minLength: 64,
        description:
          "Optional 64-char SHA-256 hex digest of the existing file for optimistic concurrency control.",
      },
    },
    ["project_path", "path", "content"],
  ),
  eng_inspect: objectSchema(
    {
      project_path: PROJECT_PATH,
      section: {
        type: ["string", "null"],
        enum: ["summary", "spine", "runs", "artifacts", null],
        description:
          "View to return: 'summary' (default, compact tree + validation + recent runs), 'spine' (full compact node tree), 'runs' (recent runs list), or 'artifacts' (file list).",
      },
      node_id: {
        type: ["string", "null"],
        minLength: 1,
        description:
          "Optional spine node ID to inspect in full detail instead of the whole project.",
      },
      run_limit: {
        type: ["integer", "null"],
        description:
          "Optional max recent runs to include (default 8 for summary, 20 for runs section; max 50).",
      },
    },
    ["project_path"],
  ),
  eng_validate: objectSchema({ project_path: PROJECT_PATH }, ["project_path"]),
  eng_build: objectSchema({ project_path: PROJECT_PATH }, ["project_path"]),
  eng_run: objectSchema(
    {
      project_path: PROJECT_PATH,
      adapter: {
        type: "string",
        enum: [...SOLVER_ADAPTER_IDS],
        description:
          "Registered functional adapter ID (defaults to 'geometry_check' when omitted).",
      },
      workshop_path: NULLABLE_WORKSHOP_PATH,
      backend: BACKEND,
      parameters: {
        ...NULLABLE_OBJECT,
        description: "Optional adapter-specific parameters object.",
      },
      force_build: {
        type: "boolean",
        description: "Rebuild CAD artifacts before running the adapter.",
      },
    },
    ["project_path"],
  ),
  eng_get_run: objectSchema(
    {
      project_path: PROJECT_PATH,
      run_id: { ...STRING, description: "Persisted run_id from runs/." },
    },
    ["project_path", "run_id"],
  ),
  eng_update_node: objectSchema(
    {
      project_path: PROJECT_PATH,
      node_id: { ...STRING, description: "Target node ID in spine.yaml." },
      patch: {
        ...OBJECT,
        description:
          "Partial SpineNode patch object (allowed fields: description, parameters, ports, connections, source, transform, variants, active_variant, requirements, children, metadata). Each port requires { id, kind, interface?: { standard } }.",
      },
    },
    ["project_path", "node_id", "patch"],
  ),
  eng_list_adapters: objectSchema({ project_path: NULLABLE_PROJECT_PATH }, []),
  eng_probe_adapters: objectSchema(
    {
      project_path: NULLABLE_PROJECT_PATH,
      backend: BACKEND,
      adapter: {
        type: ["string", "null"],
        minLength: 1,
        description:
          "Optional single adapter ID to return full probe and Rust capability details for.",
      },
      available_only: {
        type: ["boolean", "null"],
        description:
          "If true, return only adapters currently available on this host.",
      },
    },
    [],
  ),
  eng_validate_workshop: objectSchema(
    {
      workshop_path: WORKSHOP_PATH,
    },
    ["workshop_path"],
  ),
  eng_evaluate_workshop: objectSchema(
    {
      project_path: PROJECT_PATH,
      workshop_path: WORKSHOP_PATH,
      build: {
        type: "boolean",
        description: "Rebuild project CAD before evaluating workshop DFM.",
      },
    },
    ["project_path", "workshop_path"],
  ),
  eng_generate_traveler: objectSchema(
    {
      project_path: PROJECT_PATH,
      workshop_path: WORKSHOP_PATH,
      node_ids: {
        type: ["array", "null"],
        items: STRING,
        description: "Optional list of spine node IDs to include in the traveler.",
      },
    },
    ["project_path", "workshop_path"],
  ),
  eng_ingest_traveler_readings: objectSchema(
    {
      project_path: PROJECT_PATH,
      workshop_path: NULLABLE_WORKSHOP_PATH,
      traveler_id: { ...STRING, description: "Generated traveler ID." },
      update_spine: {
        type: "boolean",
        description: "Update spine requirement verification statuses from readings.",
      },
      readings: {
        type: "array",
        description: "Measured readings keyed by traveler step_id.",
        items: {
          type: "object",
          properties: {
            step_id: STRING,
            value: {
              type: ["object", "null"],
              properties: {
                value: { type: "number" },
                unit: STRING,
              },
              required: ["value", "unit"],
              additionalProperties: false,
            },
            passed_manual_check: { type: ["boolean", "null"] },
            skipped: { type: "boolean" },
            notes: { type: ["string", "null"] },
            measured_at: { type: "string", minLength: 1, format: "date-time" },
          },
          required: ["step_id"],
          additionalProperties: false,
        },
      },
    },
    ["project_path", "traveler_id", "readings"],
  ),
  eng_execute_hardware: objectSchema(
    {
      project_path: PROJECT_PATH,
      workshop_path: WORKSHOP_PATH,
      equipment_id: {
        ...STRING,
        description: "Equipment ID declared in workshop.yaml.",
      },
      operation: {
        ...STRING,
        description: "Driver operation name (e.g. 'measure', 'print', 'set_output').",
      },
      parameters: {
        ...NULLABLE_OBJECT,
        description: "Optional operation parameters.",
      },
    },
    ["project_path", "workshop_path", "equipment_id", "operation"],
  ),
  eng_list_hardware_drivers: objectSchema(
    {
      project_path: PROJECT_PATH,
    },
    ["project_path"],
  ),
  eng_cad_mcp_list_tools: objectSchema(
    {
      project_path: PROJECT_PATH,
      tool_name: {
        type: ["string", "null"],
        minLength: 1,
        description:
          "Optional exact CAD MCP tool name to return its full description and input_schema.",
      },
      filter: {
        type: ["string", "null"],
        minLength: 1,
        description:
          "Optional case-insensitive substring filter over CAD tool names and summaries.",
      },
    },
    ["project_path"],
  ),
  eng_cad_mcp_call_tool: objectSchema(
    {
      project_path: PROJECT_PATH,
      tool_name: {
        ...STRING,
        description: "Exact CAD MCP tool name discovered via cad_list_tools.",
      },
      arguments: {
        ...OBJECT,
        description: "Arguments matching the CAD tool's input_schema.",
      },
    },
    ["project_path", "tool_name", "arguments"],
  ),
};

const DESCRIPTIONS: Record<EngineeringMethod, string> = {
  eng_create_project:
    "Scaffold a new or empty engineering project directory with starter spine.yaml. Returns project_path, spine_sha256, and validation. Requires approval.",
  eng_write_source:
    "Create or hash-checked overwrite a Python (.py) file under scripts/ (only scripts/*.py allowed; cannot write YAML/JSON or files outside scripts/). Returns path, sha256, byte_count, created. Requires approval.",
  eng_inspect:
    "Inspect project spine, validation, recent runs, and artifacts (read-only). Returns a compact summary by default; pass node_id for one node in full, or section ('spine'|'runs'|'artifacts') for focused views.",
  eng_validate:
    "Validate spine.yaml schema, units, transforms, ports, and requirement rules (read-only). Returns valid, node_count, spine_sha256, and issues.",
  eng_build:
    "Build spine.yaml source-bound part scripts into immutable hashed AP242 STEP, native SolidCraft (.sc), USDA, and glTF artifacts under artifacts/<run_id>/. Atomically replaces artifacts/latest/ — never store custom files in artifacts/latest/ (use evidence/). Requires approval.",
  eng_run:
    "Run any registered functional engineering solver adapter by ID. Run cad_build first for geometry-dependent adapters; pass workshop_path for workshop_dfm. Returns run_id, status, metrics, requirement_results, and artifacts.",
  eng_get_run:
    "Read full metrics, requirement_results, inputs, and artifact paths for a persisted run_id (read-only).",
  eng_update_node:
    "Patch a single node in spine.yaml (parameters, ports, connections, requirements, source, transform, children, metadata). Returns only the updated node summary and validation status. Requires approval.",
  eng_list_adapters:
    "List the 22 registered functional engineering adapter IDs (read-only).",
  eng_probe_adapters:
    "Check native/Docker availability and versions of engineering adapters (read-only). Returns a compact table by default; pass adapter='<id>' for full capability details or available_only=true.",
  eng_validate_workshop:
    "Validate a portable workshop.yaml capability profile (read-only). Returns valid, workshop_id, fabrication/instrument counts, and issues.",
  eng_evaluate_workshop:
    "Run workshop DFM evaluation against a workshop.yaml profile (checks build volume, wall thickness, tolerances, part splitting). Returns findings, metrics, and run_id. Requires approval.",
  eng_generate_traveler:
    "Generate a Tier B measurement/inspection traveler for specified or all spine nodes against workshop.yaml. Returns traveler summary and artifact path. Requires approval.",
  eng_ingest_traveler_readings:
    "Ingest measured Tier B traveler readings with provenance and optional spine verification updates. Requires approval.",
  eng_execute_hardware:
    "Execute a Tier A hardware/instrument driver operation. Enforces driver safety limits and requires explicit human approval. Never pass an approval field in arguments.",
  eng_list_hardware_drivers:
    "List available hardware drivers and their tiers (tier_a/tier_b/tier_c) (read-only).",
  eng_cad_mcp_list_tools:
    "Discover CAD MCP tools in the project session (read-only). Returns a compact catalog (name, 1-line summary, arg names) by default; pass tool_name='<name>' to get the full JSON schema for one tool, or filter='<text>'.",
  eng_cad_mcp_call_tool:
    "Call a CAD MCP tool by exact tool_name in the project session. Inspect its schema first with cad_list_tools({ tool_name }). Writes follow the trusted run policy.",
};

interface SolverToolSpec {
  description: string;
  workshopPath?: "required" | "optional";
  parametersDescription?: string;
  parametersSchema?: Record<string, unknown>;
  includeForceBuild?: boolean;
}

const SOLVER_TOOL_SPECS: Record<SolverAdapterId, SolverToolSpec> = {
  geometry_check: {
    description:
      "Run CAD geometry verification (bounding box, volume, mass, static & kinematic-sweep interference, wall thickness hollowness, RF keep-out checks). Requires cad_build artifacts. Returns run_id, metrics, and requirement_results.",
    includeForceBuild: true,
  },
  robotics_sim: {
    description:
      "Run MuJoCo rigid-body robotics dynamics simulation from the project's MJCF entrypoint. Returns run_id, trajectory/dynamics metrics, requirement_results, and artifacts.",
    parametersDescription:
      "Optional dynamics parameters (e.g. duration, timestep, entrypoint overrides).",
  },
  workshop_dfm: {
    description:
      "Run portable workshop.yaml DFM evaluation (build volume, wall thickness, tolerances, overhangs, part splitting). Requires workshop_path and cad_build artifacts.",
    workshopPath: "required",
    includeForceBuild: true,
  },
  geometric_dfm: {
    description:
      "Run geometric DFM analysis (wall thickness, draft angles, undercut/radius checks) on built CAD geometry.",
    workshopPath: "optional",
    includeForceBuild: true,
  },
  feature_based_dfm: {
    description:
      "Run feature-based CNC/machining DFM analysis (holes, pockets, tool access, internal radii) on built CAD geometry.",
    workshopPath: "optional",
    includeForceBuild: true,
  },
  fdm_dfm: {
    description:
      "Run FDM 3D-printing slicer DFM analysis (overhangs, support volume, print time, filament mass, bed fit) on built CAD geometry.",
    workshopPath: "optional",
    includeForceBuild: true,
  },
  meshing: {
    description:
      "Generate volumetric or surface finite-element meshes (Gmsh) from built CAD STEP geometry for downstream FEA/CFD.",
    parametersDescription:
      "Optional meshing parameters (e.g. mesh_size, element_order, sanitize_boundary).",
    includeForceBuild: true,
  },
  modeling: {
    description:
      "Render multi-angle, milestone, or cutaway visual inspection images of built CAD/glTF assemblies (Blender Cycles).",
    parametersDescription:
      "Optional render parameters (e.g. { mode: 'milestone' | 'cutaway', views, resolution }).",
    includeForceBuild: true,
  },
  structural_analysis: {
    description:
      "Run volumetric structural/thermal FEA (CalculiX + Gmsh) to compute von Mises stress, safety factor, peak deflection, and reaction equilibrium.",
    parametersDescription:
      "Optional FEA parameters (e.g. loads, constraints, mesh_size, material overrides).",
    includeForceBuild: true,
  },
  multiphysics: {
    description:
      "Run coupled multiphysics simulation (Elmer: thermal-structural, heat transfer, EM-thermal) on meshed CAD geometry.",
    includeForceBuild: true,
  },
  cfd: {
    description:
      "Run computational fluid dynamics (OpenFOAM) for flow, pressure drop, and convective thermal analysis.",
    includeForceBuild: true,
  },
  aerodynamics: {
    description:
      "Run aerodynamic CFD analysis (SU2) for lift, drag, and surface pressure distributions.",
    includeForceBuild: true,
  },
  pcb_design: {
    description:
      "Run KiCad PCB design checks (ERC, DRC, BOM, Gerbers/drill/pos, SVG, and 3D STEP export) with structured violation diagnostics.",
    parametersDescription:
      "Optional KiCad parameters: schematic (.kicad_sch), pcb (.kicad_pcb), tasks (erc|drc|gerbers|drill|bom|pos|step|svg), svg_layers, max_diagnostics, timeout_seconds.",
    parametersSchema: {
      schematic: {
        type: "string",
        minLength: 1,
        description: "Project-relative path to the KiCad schematic (.kicad_sch).",
      },
      pcb: {
        type: "string",
        minLength: 1,
        description: "Project-relative path to the KiCad PCB layout (.kicad_pcb).",
      },
      tasks: {
        type: "array",
        items: {
          type: "string",
          enum: [
            "erc",
            "drc",
            "gerbers",
            "drill",
            "bom",
            "pos",
            "step",
            "svg",
            "netlist",
            "render",
          ],
        },
        description:
          "KiCad CLI tasks to execute. Defaults to ['erc','bom'] for schematic and ['drc','gerbers','drill','pos','svg'] for pcb.",
      },
      svg_layers: {
        type: "string",
        minLength: 1,
        description:
          "Comma-separated KiCad layers for SVG export (e.g. 'F.Cu,B.Cu,Edge.Cuts').",
      },
      max_diagnostics: {
        type: "integer",
        description:
          "Maximum number of structured ERC/DRC diagnostic items returned inline (default 50).",
      },
      timeout_seconds: {
        type: "number",
        description: "Per-command execution timeout in seconds.",
      },
    },
  },
  pcb_dfm: {
    description:
      "Run PCB manufacturing DFM and fabrication preflights (KiBot: ERC/DRC, trace/space, annular ring, solder mask slivers, courtyard collisions, bench reflow fit) with structured diagnostics.",
    workshopPath: "optional",
    parametersDescription:
      "Optional KiBot parameters: schematic, pcb, extra_files, min_trace_width, min_clearance, min_annular_ring, min_solder_mask_sliver, max_diagnostics, timeout_seconds.",
    parametersSchema: {
      schematic: {
        type: "string",
        minLength: 1,
        description: "Project-relative path to the KiCad schematic (.kicad_sch).",
      },
      pcb: {
        type: "string",
        minLength: 1,
        description: "Project-relative path to the KiCad PCB layout (.kicad_pcb).",
      },
      extra_files: {
        type: "array",
        items: { type: "string", minLength: 1 },
        description: "Additional project-relative companion files to stage for KiBot.",
      },
      min_trace_width: {
        description: "Minimum copper trace width override (e.g. { value: 0.127, unit: 'mm' }).",
      },
      min_clearance: {
        description: "Minimum copper clearance override (e.g. { value: 0.127, unit: 'mm' }).",
      },
      min_annular_ring: {
        description: "Minimum annular ring override (e.g. { value: 0.13, unit: 'mm' }).",
      },
      min_solder_mask_sliver: {
        description: "Minimum solder mask sliver override (e.g. { value: 0.1, unit: 'mm' }).",
      },
      max_diagnostics: {
        type: "integer",
        description:
          "Maximum number of structured ERC/DRC diagnostic items returned inline (default 50).",
      },
      timeout_seconds: {
        type: "number",
        description: "Execution timeout in seconds.",
      },
    },
  },
  circuit_sim: {
    description:
      "Run SPICE circuit simulation (ngspice or Xyce: DC, AC, transient, Monte Carlo) against electrical requirements.",
    parametersDescription:
      "Optional SPICE parameters: netlist (.cir path) or netlist_content (inline netlist), engine ('ngspice'|'xyce'), analysis ('dc'|'ac'|'tran'|'monte_carlo'), circuit_parameters, metric_units, timeout_seconds.",
    parametersSchema: {
      netlist: {
        type: "string",
        minLength: 1,
        description: "Project-relative path to a SPICE netlist file (.cir/.sp).",
      },
      netlist_content: {
        type: "string",
        minLength: 1,
        description: "Inline SPICE netlist text (used when netlist path is omitted).",
      },
      schematic: {
        type: "string",
        minLength: 1,
        description:
          "Optional KiCad .kicad_sch path to auto-export to SPICE via kicad-cli.",
      },
      extra_commands: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional SPICE directives (e.g. .op, .ac, .meas) appended before .end.",
      },
      preset: {
        type: "string",
        enum: ["ac_filter", "dc_bias", "tran_step"],
        description:
          "Optional engine-safe SPICE preset emitting valid .ac/.op/.tran + .meas directives.",
      },
      probe_node: {
        type: "string",
        description: "Node name to measure when using a SPICE preset (default 'out').",
      },
      engine: {
        type: "string",
        enum: ["ngspice", "xyce"],
        description: "SPICE solver binary: 'ngspice' (default) or 'xyce'.",
      },
      analysis: {
        type: "string",
        enum: ["dc", "ac", "tran", "monte_carlo"],
        description: "Analysis mode: 'dc', 'ac' (default), 'tran', or 'monte_carlo'.",
      },
      circuit_parameters: {
        type: "object",
        additionalProperties: true,
        description:
          "Map of .param overrides (numeric or { value, unit } Pint quantities).",
      },
      metric_units: {
        type: "object",
        additionalProperties: true,
        description: "Optional unit overrides keyed by SPICE .meas output name.",
      },
      timeout_seconds: {
        type: "number",
        description: "Execution timeout in seconds.",
      },
    },
  },
  wiring_harness: {
    description:
      "Verify wiring harnesses (WireViz-compatible YAML): ampacity, voltage drop, KiCad connector pinout cross-check, workshop wire/connector/crimper stock, wiring.csv, and SVG diagram.",
    workshopPath: "optional",
    parametersDescription:
      "Optional harness parameters: harness (YAML path) or harness_content, schematic (.kicad_sch for pinout cross-check), conductor_temp_c, max_voltage_drop_pct, max_diagnostics.",
    parametersSchema: {
      harness: {
        type: "string",
        minLength: 1,
        description: "Project-relative path to a WireViz-compatible harness YAML file.",
      },
      harness_content: {
        description: "Inline harness YAML string or mapping.",
      },
      schematic: {
        type: "string",
        minLength: 1,
        description:
          "Optional project-relative KiCad .kicad_sch path to cross-check connector pinouts and net continuity.",
      },
      conductor_temp_c: {
        type: "number",
        description: "Conductor operating temperature in C for resistance/voltage-drop (default 60).",
      },
      max_voltage_drop_pct: {
        type: "number",
        description: "Maximum allowed voltage drop percentage per rail (default 5.0).",
      },
      max_diagnostics: {
        type: "integer",
        description: "Maximum inline diagnostic items returned (default 50).",
      },
    },
  },
  rf_network: {
    description:
      "Run RF link budget, receiver NF/IIP3/sensitivity cascade, and Touchstone S-parameter network analysis.",
    parametersDescription:
      "Optional RF network parameters: touchstone (.s1p/.s2p path) or touchstone_content, link_budget, cascade, frequency, distance, tx_power, tx_gain, rx_gain, stages, bandwidth, temperature, required_snr.",
    parametersSchema: {
      touchstone: {
        type: "string",
        minLength: 1,
        description: "Project-relative path to a Touchstone .s1p or .s2p file.",
      },
      touchstone_content: {
        type: "string",
        minLength: 1,
        description: "Inline Touchstone S-parameter text.",
      },
      link_budget: {
        type: "object",
        additionalProperties: true,
        description: "Friis link budget config (tx_power, tx_gain, rx_gain, frequency, distance, losses).",
      },
      cascade: {
        type: "object",
        additionalProperties: true,
        description: "Receiver cascade config (stages, bandwidth, temperature, required_snr).",
      },
      frequency: {
        description: "Center frequency (e.g. { value: 2.45, unit: 'GHz' }).",
      },
      distance: {
        description: "Link distance (e.g. { value: 100, unit: 'm' }).",
      },
    },
  },
  electromagnetics: {
    description:
      "Run 3D full-wave FDTD electromagnetic simulation (openEMS) for enclosure/PCB/battery antenna detuning and near-field coupling.",
    parametersDescription:
      "Optional openEMS parameters: script (project-relative Python simulation script writing openems-summary.json), timeout_seconds.",
    parametersSchema: {
      script: {
        type: "string",
        minLength: 1,
        description:
          "Project-relative path to the openEMS Python simulation script.",
      },
      timeout_seconds: {
        type: "number",
        description: "Execution timeout in seconds.",
      },
    },
    includeForceBuild: true,
  },
  antenna_analysis: {
    description:
      "Run NEC2 antenna simulation for resonant frequency, S11/VSWR, feedpoint impedance, and 3D radiation pattern/gain.",
    parametersDescription:
      "Optional NEC2 parameters: nec_file (path) or antenna_type ('dipole'|'monopole'|'yagi'), frequency, wire_radius, segments, z0, timeout_seconds.",
    parametersSchema: {
      nec_file: {
        type: "string",
        minLength: 1,
        description: "Project-relative path to a NEC2 card deck (.nec).",
      },
      antenna_type: {
        type: "string",
        enum: ["dipole", "monopole", "yagi"],
        description: "Built-in antenna generator type when nec_file is omitted.",
      },
      frequency: {
        description: "Operating frequency (e.g. { value: 2450, unit: 'MHz' }).",
      },
      wire_radius: {
        description: "Wire radius (e.g. { value: 1.0, unit: 'mm' }).",
      },
      segments: {
        type: "integer",
        description: "Number of NEC2 wire segments.",
      },
      z0: {
        description: "Reference impedance in ohms (default 50).",
      },
      timeout_seconds: {
        type: "number",
        description: "Execution timeout in seconds.",
      },
    },
  },
  materials: {
    description:
      "Query the attributed material property catalog (mechanical, thermal, electrical properties) and project overrides.",
    parametersDescription:
      "Optional material query parameters (e.g. query, material_id, properties).",
  },
  standard_parts: {
    description:
      "Search, download, and import standard mechanical/electronic CAD parts (fasteners, bearings, connectors) into parts/.",
    parametersDescription:
      "Optional part search/import parameters (e.g. query, source, part_id, import_to_parts).",
  },
  mdo: {
    description:
      "Run multidisciplinary design optimization (MDO) coordinating nested functional solver adapters against objectives and constraints.",
    includeForceBuild: true,
  },
};

function buildSolverToolDefinition(
  adapter: SolverAdapterId,
): EngineeringToolDefinition {
  const spec = SOLVER_TOOL_SPECS[adapter];
  const properties: Record<string, unknown> = {
    project_path: PROJECT_PATH,
  };
  const required: string[] = ["project_path"];
  if (spec.workshopPath === "required") {
    properties.workshop_path = WORKSHOP_PATH;
    required.push("workshop_path");
  } else if (spec.workshopPath === "optional") {
    properties.workshop_path = NULLABLE_WORKSHOP_PATH;
  }
  properties.backend = BACKEND;
  properties.parameters = spec.parametersSchema
    ? {
        ...NULLABLE_OBJECT,
        properties: spec.parametersSchema,
        description:
          spec.parametersDescription ??
          `Optional ${adapter}-specific parameters object.`,
      }
    : {
        ...NULLABLE_OBJECT,
        description:
          spec.parametersDescription ??
          `Optional ${adapter}-specific parameters object.`,
      };
  if (spec.includeForceBuild) {
    properties.force_build = {
      type: "boolean",
      description: "Rebuild CAD artifacts before running the solver.",
    };
  }
  return {
    name: solverToolName(adapter),
    method: "eng_run",
    solverAdapter: adapter,
    description: spec.description,
    inputSchema: objectSchema(properties, required),
    readOnly: !WRITE_METHODS.has("eng_run"),
  };
}

export interface EngineeringToolDefinitionOptions {
  /**
   * When provided and `eng_run` is in `allowMethods`, replace generic
   * `solver_run` with typed per-solver tools (`solver_<adapter>`) scoped to
   * these adapter IDs. Used for specialist bots; omit for general agents.
   */
  allowSolvers?: readonly SolverAdapterId[];
}

export function engineeringToolDefinitions(
  allowMethods: readonly EngineeringMethod[],
  options?: EngineeringToolDefinitionOptions,
): EngineeringToolDefinition[] {
  if (!Array.isArray(allowMethods) || allowMethods.length === 0) {
    throw new TypeError(
      "allowMethods must explicitly list at least one engineering method.",
    );
  }
  const allowed = new Set<EngineeringMethod>();
  for (const method of allowMethods) {
    if (!(ENGINEERING_METHODS as readonly string[]).includes(method)) {
      throw new TypeError(
        "Unknown engineering method in allowlist: " + String(method),
      );
    }
    if (allowed.has(method))
      throw new TypeError("Duplicate engineering allowlist method: " + method);
    allowed.add(method);
  }
  const scopedSolvers = options?.allowSolvers;
  const validatedSolvers: SolverAdapterId[] = [];
  if (scopedSolvers && scopedSolvers.length > 0) {
    const seenSolvers = new Set<SolverAdapterId>();
    for (const adapter of scopedSolvers) {
      if (!(SOLVER_ADAPTER_IDS as readonly string[]).includes(adapter)) {
        throw new TypeError(
          "Unknown solver adapter in allowSolvers: " + String(adapter),
        );
      }
      if (seenSolvers.has(adapter)) {
        throw new TypeError(
          "Duplicate solver adapter in allowSolvers: " + adapter,
        );
      }
      seenSolvers.add(adapter);
      validatedSolvers.push(adapter);
    }
  }

  const definitions: EngineeringToolDefinition[] = [];
  for (const method of allowed) {
    if (method === "eng_run" && validatedSolvers.length > 0) {
      for (const adapter of validatedSolvers) {
        definitions.push(buildSolverToolDefinition(adapter));
      }
      continue;
    }
    definitions.push({
      name: toolNameForMethod(method),
      method,
      description: DESCRIPTIONS[method],
      inputSchema: structuredClone(SCHEMAS[method]),
      readOnly: !WRITE_METHODS.has(method),
    });
  }
  return definitions;
}

export function isEngineeringWrite(method: EngineeringMethod): boolean {
  return WRITE_METHODS.has(method);
}

function collectToolInputErrors(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  const type = schema.type;
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    const valid = types.some((candidate) => {
      switch (candidate) {
        case "object":
          return isRecord(value);
        case "array":
          return Array.isArray(value);
        case "string":
          return typeof value === "string";
        case "boolean":
          return typeof value === "boolean";
        case "number":
          return typeof value === "number" && Number.isFinite(value);
        case "integer":
          return typeof value === "number" && Number.isInteger(value);
        case "null":
          return value === null;
        default:
          return true;
      }
    });
    if (!valid) {
      const expected = Array.isArray(type) ? type.join(" or ") : String(type);
      errors.push(path + " must be " + expected + ".");
      return;
    }
  }
  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum;
    if (!allowed.some((candidate) => Object.is(candidate, value))) {
      errors.push(
        path +
          " must be one of: " +
          allowed.map((item) => JSON.stringify(item)).join(", ") +
          ".",
      );
    }
  }
  if (typeof value === "string") {
    const minLength = schema.minLength;
    if (typeof minLength === "number" && value.length < minLength) {
      errors.push(
        path + " must contain at least " + minLength + " characters.",
      );
    }
  }
  if (Array.isArray(value)) {
    const minItems = schema.minItems;
    if (typeof minItems === "number" && value.length < minItems) {
      errors.push(path + " must contain at least " + minItems + " items.");
    }
    const items = schema.items;
    if (isRecord(items)) {
      for (let index = 0; index < value.length; index++) {
        collectToolInputErrors(
          value[index],
          items,
          path + "[" + index + "]",
          errors,
        );
      }
    }
  }
  if (isRecord(value)) {
    const required = schema.required;
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === "string" && !(key in value)) {
          errors.push(path + "." + key + " is required.");
        }
      }
    }
    const properties = schema.properties;
    if (isRecord(properties)) {
      for (const [key, child] of Object.entries(properties)) {
        if (key in value && isRecord(child)) {
          collectToolInputErrors(value[key], child, path + "." + key, errors);
        }
      }
    }
    if (schema.additionalProperties === false && isRecord(properties)) {
      const allowedKeys = Object.keys(properties);
      for (const key of Object.keys(value)) {
        if (!(key in properties)) {
          errors.push(
            path +
              "." +
              key +
              " is not an allowed argument. Allowed arguments: " +
              (allowedKeys.length > 0 ? allowedKeys.join(", ") : "(none)") +
              ".",
          );
        }
      }
    }
  }
}

/** Validate the small JSON-Schema subset used by the engineering tool contracts. */
export function validateToolInput(
  value: unknown,
  schema: Record<string, unknown>,
  path = "input",
): string | undefined {
  const errors: string[] = [];
  collectToolInputErrors(value, schema, path, errors);
  return errors.length > 0 ? errors.join(" ") : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** JSON-safe persistence boundary for model arguments and engineering results. */
export function jsonClone<T>(value: T, label = "value"): T {
  if (value === undefined) return null as T;
  try {
    const text = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "bigint")
        throw new TypeError("bigint is not JSON serializable");
      if (typeof item === "number" && !Number.isFinite(item)) {
        throw new TypeError("non-finite number is not JSON serializable");
      }
      if (
        typeof item === "function" ||
        typeof item === "symbol" ||
        item === undefined
      ) {
        throw new TypeError("unsupported JSON value");
      }
      return item;
    });
    if (text === undefined)
      throw new TypeError("value is not JSON serializable");
    return JSON.parse(text) as T;
  } catch (error) {
    throw new TypeError(
      label + " must be JSON serializable: " + errorMessage(error),
    );
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** Race cooperative cancellation without leaving an unhandled late promise result. */
export function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      action();
    };
    const abort = (): void =>
      finish(() => reject(signal.reason ?? new Error("Cancelled")));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
    if (signal.aborted) abort();
  });
}

/** Build the executor around an injected session RPC or a narrow host function. */
export function resolveToolExecutor(options: {
  rpc?: EngineeringRpc;
  toolExecutor?: EngineeringToolExecutor;
  approvals?: DetailedApprovalPort;
  cadMcpApprovalPolicy?: CadMcpApprovalPolicy;
}): EngineeringToolExecutor {
  if (Boolean(options.rpc) === Boolean(options.toolExecutor)) {
    throw new TypeError("Configure exactly one of rpc or toolExecutor.");
  }
  if (options.rpc) {
    const rpc = options.rpc;
    // Deliberately no transport import or approval bypass: the injected object must be
    // EngineeringSession.agentRpc (or an equivalently approval-aware session wrapper).
    return (call) =>
      rpc.request(call.method, call.input, {
        signal: call.abortSignal,
        onDispatch: call.onDispatch,
        scope: {
          ...(call.projectPath ? { projectPath: call.projectPath } : {}),
          workspaceId: call.workspaceId,
          threadId: call.threadId,
          runId: call.runId,
        },
        cadMcpApprovalPolicy: options.cadMcpApprovalPolicy,
      });
  }
  const executor = options.toolExecutor!;
  return async (call) => {
    const write = WRITE_METHODS.has(call.method);
    const autoCadMcp = shouldAutoApproveCadMcp(
      call.method,
      call.input,
      options.cadMcpApprovalPolicy,
      Boolean(call.runId && call.projectPath),
    );
    const hardware = call.method === "eng_execute_hardware";
    if (hardware && "approval" in call.input) {
      throw new Error(
        "Caller-supplied approval is forbidden for eng_execute_hardware",
      );
    }
    const input = hardware ? structuredClone(call.input) : call.input;
    let dispatched = call;
    if (write && !autoCadMcp) {
      const action: ApprovalAction = {
        method: call.method,
        projectPath: call.projectPath,
        readOnly: false,
        workspaceId: call.workspaceId,
        threadId: call.threadId,
        runId: call.runId,
        input,
      };
      const { humanApproval } = await authorizeEngineeringAction(
        options.approvals,
        action,
        { signal: call.abortSignal, hardware },
      );
      if (hardware && humanApproval) {
        dispatched = { ...call, input: { ...input, approval: humanApproval } };
      }
    }
    call.abortSignal.throwIfAborted();
    call.onDispatch?.();
    return executor(dispatched);
  };
}
