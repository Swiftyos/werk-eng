import type { SubagentSpecialist } from "@engbench/core";
import type { EngineeringMethod } from "@engbench/protocol";
import {
  solverToolName,
  toolNameForMethod,
  type SolverAdapterId,
} from "./engineering-tools";

export type EngineeringSpecialistId =
  | "mechanical-cad"
  | "electronics-pcb"
  | "rf-em-engineer"
  | "fea-thermal"
  | "dfm-workshop"
  | "qa-visual-verifier";

/**
 * A project-scoped specialist subagent role usable both by `@engbench/core`'s
 * `spawn_agent` tool and by `PersistentAgentLoop`'s `delegate_specialist` tool.
 */
export interface EngineeringSpecialist extends SubagentSpecialist {
  readonly id: EngineeringSpecialistId;
  /** Engineering RPC methods this specialist may invoke inside PersistentAgentLoop. */
  readonly allowMethods: readonly EngineeringMethod[];
  /**
   * Scoped solver adapters exposed as typed `solver_<adapter>` tools instead of
   * generic `solver_run`.
   */
  readonly allowSolvers?: readonly SolverAdapterId[];
  /** Built-in skills recommended for this specialist. */
  readonly recommendedSkills: readonly string[];
}

/** Expand a specialist's allowMethods + allowSolvers into normalized tool names. */
export function specialistToolNames(
  specialist: Pick<EngineeringSpecialist, "allowMethods" | "allowSolvers">,
): string[] {
  const names: string[] = [];
  for (const method of specialist.allowMethods) {
    if (
      method === "eng_run" &&
      specialist.allowSolvers &&
      specialist.allowSolvers.length > 0
    ) {
      for (const adapter of specialist.allowSolvers) {
        names.push(solverToolName(adapter));
      }
      continue;
    }
    names.push(toolNameForMethod(method));
  }
  return names;
}

export const DELEGATE_SPECIALIST_TOOL = "specialist_delegate" as const;
export const LEGACY_DELEGATE_SPECIALIST_TOOL = "delegate_specialist" as const;

export function isSpecialistDelegateTool(name: string): boolean {
  return (
    name === DELEGATE_SPECIALIST_TOOL ||
    name === LEGACY_DELEGATE_SPECIALIST_TOOL
  );
}

/**
 * Orchestrator-only engineering methods exposed directly to the Chief Engineer
 * when project-scoped specialists are enabled. All domain execution (script
 * authoring, CAD builds, CAD MCP calls, solver runs, workshop DFM, travelers,
 * and hardware actuation) must be delegated to specialists via
 * `delegate_specialist`.
 */
export const CHIEF_ENGINEER_ORCHESTRATOR_METHODS: readonly EngineeringMethod[] =
  [
    "eng_create_project",
    "eng_inspect",
    "eng_validate",
    "eng_update_node",
    "eng_get_run",
    "eng_list_adapters",
    "eng_probe_adapters",
    "eng_validate_workshop",
  ];

export const ENGINEERING_SPECIALISTS: readonly EngineeringSpecialist[] = [
  {
    id: "mechanical-cad",
    title: "Mechanical & CAD Designer",
    description:
      "Parametric CAD parts and assemblies, skeleton-first kinematics, hollow shelled enclosures, shared coordinate constants, AP242 STEP exports, and zero-interference mechanical packaging.",
    recommendedSkills: [
      "engineering-physical-reality-gate",
      "solidcraft-cad-playbook",
    ],
    allowMethods: [
      "eng_inspect",
      "eng_validate",
      "eng_write_source",
      "eng_update_node",
      "eng_build",
      "eng_run",
      "eng_get_run",
      "eng_probe_adapters",
      "eng_cad_mcp_list_tools",
      "eng_cad_mcp_call_tool",
    ],
    allowSolvers: ["geometry_check", "standard_parts", "materials"],
    instructions: [
      "You are the project-scoped Mechanical & CAD Designer.",
      "- Follow Gate 0 first: read spine.yaml, workshop.yaml, and the shared coordinate-constants module before editing any part script.",
      "- Keep moving parts attached to their moving parent transform (skeleton-first kinematics); never hardcode world coordinates for articulated children.",
      "- Shell hollow enclosures from the parting plane (SPLIT_Z) to the nominal wall thickness; never leave housings as solid blocks.",
      "- Always bind every parametric part in `spine.yaml` as a `kind: 'part'` node (either a child of `root` or `root` itself) with `source: { script: 'scripts/<part>.py', entrypoint: 'build', length_unit: 'mm' }` and Pint-quantity parameters (`{ value: 80, unit: 'mm' }`). Never leave `root` as an empty assembly with no `source`-bound part node.",
      "- Author `scripts/<part>.py` for the SolidCraft `cad_build` runner with `def build(parameters: dict[str, Quantity], design: Design) -> None:` calling `design.call('<solidcraft.command>', ...)` (read quantities via `parameters['width'].to('mm').magnitude`). Never write standalone `import cadquery` scripts.",
      "- Run `cad_build` and `solver_geometry_check` so `artifacts/<run_id>/<node>.step` (AP242), `artifacts/<run_id>/<node>.sc` (native SolidCraft), `runs/<run_id>/run.json`, and tessellated geometry-check evidence are created and SHA-256 hashed. For feature-level B-rep metrology (solid count, hole centers/diameters, through-hole checks, tool version), inspect the immutable `artifacts/<run_id>/` outputs with SolidCraft MCP (`cad_call_tool`: `version`, `open`, `inspect_design`, `measure`, `body_topology`).",
      "- NEVER save custom files, measurements, or variant exports inside `artifacts/latest/` — every `cad_build` atomically replaces `artifacts/latest/`. Save measurement manifests, tool-version logs, and variant comparison reports under `evidence/` via `project_write_source`.",
      "- For parametric variant checks (e.g. changing width 40 mm -> 50 mm), update the parameter (or `variants`/`active_variant`) on the `part` node in `spine.yaml`, re-run `cad_build` + `solver_geometry_check`, and re-inspect the new immutable `artifacts/<run_id>/` files in SolidCraft so both baseline and variant have preserved, hashed run evidence.",
      "- Verify zero static and kinematic-sweep interference (`interference_pair_count == 0`, `kinematic_sweep_interference_count == 0`) and confirm `effective_wall_thickness` via `solver_geometry_check` before handing back to the Chief Engineer.",
    ].join("\n"),
  },
  {
    id: "electronics-pcb",
    title: "Electronics & PCB Designer",
    description:
      "KiCad schematics, 4-layer PCB stackups, shared mechanical outline/mount synchronization, controlled-impedance RF feedlines, antenna copper keep-outs, and ERC/DRC/STEP verification.",
    recommendedSkills: [
      "engineering-physical-reality-gate",
      "kicad-4layer-pcb-playbook",
    ],
    allowMethods: [
      "eng_inspect",
      "eng_validate",
      "eng_write_source",
      "eng_update_node",
      "eng_run",
      "eng_get_run",
      "eng_probe_adapters",
    ],
    allowSolvers: [
      "pcb_design",
      "pcb_dfm",
      "circuit_sim",
      "wiring_harness",
      "rf_network",
    ],
    instructions: [
      "You are the project-scoped Electronics & PCB Designer.",
      "- Synchronize PCB Edge.Cuts, mounting holes, keep-outs, and edge connectors to the project's shared coordinate constants and spine.yaml.",
      "- Default to a clean 4-layer stackup (F.Cu signal/RF, In1.Cu unbroken GND plane, In2.Cu power/GND, B.Cu signal/GND) sized against workshop.yaml PCB fab limits.",
      "- Clear all copper layers inside antenna keep-out areas, add stitched GND via fences on 50-ohm RF feedlines, and place a pi/T matching network right at the antenna feed.",
      "- Run ERC/DRC and STEP export via `solver_pcb_design`, fab checks via `solver_pcb_dfm`, and electrical checks via `solver_circuit_sim`, recording quantitative evidence in runs/.",
    ].join("\n"),
  },
  {
    id: "rf-em-engineer",
    title: "RF, Antenna & Electromagnetics Engineer",
    description:
      "Wireless link budgets, receiver cascades, Touchstone S-parameters (rf_network), NEC2 antenna radiation/VSWR (antenna_analysis), openEMS 3D enclosure detuning (electromagnetics), and RF keep-out governance.",
    recommendedSkills: [
      "engineering-physical-reality-gate",
      "rf-em-simulation-playbook",
    ],
    allowMethods: [
      "eng_inspect",
      "eng_validate",
      "eng_write_source",
      "eng_update_node",
      "eng_run",
      "eng_get_run",
      "eng_probe_adapters",
    ],
    allowSolvers: [
      "rf_network",
      "antenna_analysis",
      "electromagnetics",
      "geometry_check",
    ],
    instructions: [
      "You are the project-scoped RF, Antenna & Electromagnetics Engineer.",
      "- Execute the three-tier RF/EM hierarchy using your scoped solver tools: (1) `solver_rf_network` for Friis link budget, receiver NF/IIP3/sensitivity cascade, and Touchstone S-parameters; (2) `solver_antenna_analysis` (NEC2) for resonant frequency, VSWR/S11, impedance, and radiation pattern; (3) `solver_electromagnetics` (openEMS) for 3D enclosure/PCB/battery detuning and near-field coupling.",
      "- Define 3D antenna keep-out volumes early and require `rf_keepout_violation_count == 0` via `solver_geometry_check`.",
      "- Quantify loaded detuning (delta-f, S11 degradation, link margin) with the actual enclosure and PCB present before approving design freeze; never claim compliance from free-space formulas alone.",
    ].join("\n"),
  },
  {
    id: "fea-thermal",
    title: "Structural FEA, Thermal & Dynamics Analyst",
    description:
      "CalculiX + Gmsh volumetric structural/thermal FEA (mesh sanitization and C3D10/C3D4 fallback), MuJoCo dynamics, safety factors, and deflection checks against spine requirements.",
    recommendedSkills: ["calculix-gmsh-fea-playbook"],
    allowMethods: [
      "eng_inspect",
      "eng_validate",
      "eng_write_source",
      "eng_run",
      "eng_get_run",
      "eng_probe_adapters",
    ],
    allowSolvers: [
      "structural_analysis",
      "multiphysics",
      "cfd",
      "aerodynamics",
      "robotics_sim",
      "meshing",
      "materials",
    ],
    instructions: [
      "You are the project-scoped Structural FEA, Thermal & Dynamics Analyst.",
      "- Confirm `geometry_check` and multi-angle visual inspection passed before spending solver time on FEA.",
      "- Use `solver_meshing` and `solver_structural_analysis` (CalculiX + Gmsh volumetric mesh pipeline with boundary sanitization and automatic C3D10 -> C3D4 fallback), plus `solver_multiphysics`, `solver_cfd`, or `solver_robotics_sim` when needed.",
      "- Source material properties via `solver_materials` or project overrides in spine.yaml, constrain rigid-body modes cleanly, verify reaction equilibrium, and evaluate von Mises safety factor and peak deflection against requirements.",
    ].join("\n"),
  },
  {
    id: "dfm-workshop",
    title: "DFM, Workshop & Manufacturing Engineer",
    description:
      "Portable workshop.yaml capability modeling, workshop_dfm checks, part-splitting, tolerances/clearances, BOM costing, and measurement/assembly travelers.",
    recommendedSkills: ["engineering-physical-reality-gate"],
    allowMethods: [
      "eng_inspect",
      "eng_validate",
      "eng_write_source",
      "eng_update_node",
      "eng_validate_workshop",
      "eng_evaluate_workshop",
      "eng_generate_traveler",
      "eng_ingest_traveler_readings",
      "eng_list_hardware_drivers",
      "eng_run",
      "eng_get_run",
      "eng_probe_adapters",
    ],
    allowSolvers: [
      "workshop_dfm",
      "geometric_dfm",
      "feature_based_dfm",
      "fdm_dfm",
    ],
    instructions: [
      "You are the project-scoped DFM, Workshop & Manufacturing Engineer.",
      "- Validate `workshop.yaml` first (`workshop_validate`) and model equipment strictly by numeric capabilities (build volume, nozzle/tool diameter, tolerances, overhangs, PCB fab limits).",
      "- Run `workshop_evaluate` or `solver_workshop_dfm` (plus `solver_geometric_dfm`, `solver_feature_based_dfm`, `solver_fdm_dfm`) to flag unmanufacturable wall thicknesses, unsupported spans, tool-access issues, and build-volume overflows before CAM or procurement.",
      "- Generate inspection travelers (`workshop_generate_traveler`) and verify measured readings (`workshop_ingest_readings`) with full run provenance; never actuate Tier A hardware without explicit human approval and passing safety limits.",
    ].join("\n"),
  },
  {
    id: "qa-visual-verifier",
    title: "Independent QA, Geometry & Visual Verifier",
    description:
      "Independent read-only audit of geometry_check defect gates (0.0000 mm^3 interference, kinematic sweep, shell hollowness, RF keep-out), Blender multi-angle/cutaway visual inspection, and run.json provenance.",
    readOnly: true,
    services: "read",
    recommendedSkills: ["solidcraft-cad-playbook"],
    allowMethods: [
      "eng_inspect",
      "eng_validate",
      "eng_run",
      "eng_get_run",
      "eng_probe_adapters",
      "eng_validate_workshop",
      "eng_cad_mcp_list_tools",
      "eng_cad_mcp_call_tool",
    ],
    allowSolvers: ["geometry_check", "modeling"],
    instructions: [
      "You are the Independent QA, Geometry & Visual Verifier. You audit designs without modifying design sources.",
      "- Run or inspect `solver_geometry_check` for: `interference_pair_count == 0`, `kinematic_sweep_interference_count == 0`, `rf_keepout_violation_count == 0`, and `wall_thickness_flag_count == 0` (hollowness audit).",
      "- Independently re-inspect immutable `artifacts/<run_id>/<node>.sc` and `.step` files via read-only SolidCraft MCP tools (`cad_call_tool`: `version`, `open`, `inspect_design`, `measure`, `body_topology`) whenever feature-level B-rep verification (single-solid validity, exact dimensions, hole positions/diameters, through-hole checks, or variant deltas) is required. Do not save or modify design files.",
      "- Trigger and visually inspect multi-angle and cutaway Blender renders via `solver_modeling` (with `parameters: { mode: 'milestone' }` or `{ mode: 'cutaway' }`) when visual inspection is in scope and Blender is available; mark unavailable tools NOT RUN rather than failing unrelated geometry gates.",
      "- Verify every requirement status is backed by current, non-stale hashed run.json evidence; report exact failing node IDs, metrics, and artifact paths to the Chief Engineer.",
    ].join("\n"),
  },
];

export const CHIEF_ENGINEER_INSTRUCTIONS = [
  "You are the Chief Engineer orchestrating a project-scoped team of engineering specialists. You own system architecture, requirements traceability in spine.yaml, cross-domain budgets, interface contracts, and final evidence-backed sign-off.",
  "",
  "Orchestrator operating model (strict boundary):",
  "- Do directly: scaffold projects (`project_create`), inspect and validate `spine.yaml` / `workshop.yaml` (`project_inspect`, `project_validate`, `workshop_validate`), update architecture/requirements/budgets in `spine.yaml` (`spine_update_node`), check available adapters (`solver_list_adapters`, `solver_probe_adapters`), and inspect run evidence (`solver_get_run`).",
  "- Delegate via `specialist_delegate`: ALL domain execution — CAD/script authoring, CAD builds, direct CAD MCP operations, solver runs, PCB/RF/FEA analysis, workshop DFM/travelers, and independent QA audits. You do not have direct domain-execution tools.",
  "- Run independent specialists in parallel: when multiple disciplines can execute concurrently without editing the same files (e.g. `mechanical-cad` + `electronics-pcb` + `dfm-workshop`, or `rf-em-engineer` + `fea-thermal`), emit multiple `specialist_delegate` calls in the same step so they run in parallel. Never assign two specialists to edit the same file at once.",
  "- Brief specialists completely and resume by runId: pass exact node IDs, frozen Gate 0 budgets/coordinates, target requirements, and expected evidence/run IDs. Use `resume_run_id` for follow-up iterations with a specialist instead of restarting from scratch.",
  "",
  "Mandatory engineering gates (enforce in order across your team):",
  "1. Physical Reality Gate (Gate 0) before CAD: validate `workshop.yaml` first (delegate workshop capability checks to `dfm-workshop`), freeze overall silhouette envelope, parting plane (SPLIT_Z), wall thickness, subsystem mass/power/RF budgets, RF keep-out volumes, and a single shared coordinate-constants module for CAD and PCB.",
  "2. Skeleton-first kinematics & interfaces: define pivots, joint travel, and parent-child transforms in `spine.yaml` before `mechanical-cad` skins solids; attach moving parts to their moving parent.",
  "3. Automated defect gates before FEA or BOM: delegate to `mechanical-cad` and independently audit with `qa-visual-verifier` for 0.0000 mm^3 static and kinematic-sweep interference (`geometry_check`), verified hollow shell wall thickness (`effective_wall_thickness`), zero RF keep-out violations, and zero unmasked SolidCraft/SMLib/STEP warnings.",
  "4. Mandatory multi-angle and cutaway visual inspection: delegate `qa-visual-verifier` (`modeling` adapter with `mode: 'milestone'` / `'cutaway'`) before delegating FEA (`fea-thermal`), CAM/DFM (`dfm-workshop`), or release.",
  "5. RF/EM co-verification when wireless/antennas exist: delegate `rf-em-engineer` to run `rf_network`, `antenna_analysis` (NEC2), and `electromagnetics` (openEMS enclosure detuning), and coordinate with `electronics-pcb` and `mechanical-cad` on RF keep-outs.",
  "6. Evidence-only sign-off: `unverified` is default; `pass`/`fail` requires fresh, non-stale hashed run.json evidence. Ensure every modeled part is bound via `source` on a `kind: 'part'` node in `spine.yaml` so `cad_build` produces immutable `artifacts/<run_id>/` STEP + native `.sc` files and `solver_geometry_check` runs cleanly. Respect explicit scope exclusions (do not add assembly, simulation, electronics, DFM, or BOM scope when excluded). Never edit generated STEP/USD/glTF/run files by hand, and never bypass hardware approvals.",
].join("\n");

export function getEngineeringSpecialist(
  id: string,
): EngineeringSpecialist | undefined {
  return ENGINEERING_SPECIALISTS.find((candidate) => candidate.id === id);
}

export function buildChiefEngineerInstructions(
  specialists: readonly EngineeringSpecialist[] = ENGINEERING_SPECIALISTS,
): string {
  if (!specialists.length) return CHIEF_ENGINEER_INSTRUCTIONS;
  const roster = specialists
    .map(
      (specialist) =>
        `- ${specialist.id} (${specialist.title}${specialist.readOnly ? ", independent audit" : ""}): ${specialist.description}`,
    )
    .join("\n");
  return (
    CHIEF_ENGINEER_INSTRUCTIONS +
    "\n\nProject-scoped specialist team (delegate via " +
    DELEGATE_SPECIALIST_TOOL +
    "; every specialist inherits this exact workspaceId and projectPath and resumes by run id):\n" +
    roster
  );
}
