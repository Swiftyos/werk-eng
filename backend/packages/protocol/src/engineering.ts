/** Wire contracts only. This package must not import host, UI, or solver code. */
export const NODE_KINDS = [
  "part",
  "assembly",
  "system",
  "workcell",
  "line",
  "plant",
] as const;
export type NodeKind = (typeof NODE_KINDS)[number];
export const PORT_KINDS = [
  "mechanical",
  "thermal",
  "electrical",
  "fluid",
  "rf",
  "material_flow",
] as const;
export type PortKind = (typeof PORT_KINDS)[number];
export type VerificationStatus =
  "unverified" | "pass" | "fail" | "stale" | "error";
export type RunStatus =
  "pending" | "running" | "succeeded" | "failed" | "cancelled";
export type HardwareTier = "tier_a" | "tier_b" | "tier_c";
export type ExecutionBackend = "auto" | "native" | "docker";
export type ResolvedBackend = "native" | "docker" | "unavailable";
export type DfmSeverity = "pass" | "warn" | "fail";

export interface DfmFinding {
  id: string;
  category: string;
  severity: DfmSeverity;
  node_ids?: string[];
  feature_id?: string | null;
  actual?: Quantity | null;
  limit?: Quantity | null;
  margin?: Quantity | null;
  message: string;
  recommendation?: string;
}

export interface AdapterAvailability {
  adapter: string;
  domain: string;
  available: boolean;
  backend: ResolvedBackend;
  binary_or_package: string;
  version?: string | null;
  docker_image?: string | null;
  docker_digest?: string | null;
  docker_platform?: string | null;
  unavailable_reason?: string | null;
  install_hint: string;
}

export interface Quantity {
  value: number;
  unit: string;
}
export type ParameterValue =
  | Quantity
  | string
  | number
  | boolean
  | null
  | ParameterValue[]
  | { [key: string]: ParameterValue };
export interface Vector3 {
  x: Quantity;
  y: Quantity;
  z: Quantity;
}
export interface Direction {
  x: number;
  y: number;
  z: number;
}
export interface Transform {
  translation?: Vector3;
  rotation?: { axis: Direction; angle: Quantity };
  scale?: number;
}
export interface Port {
  id: string;
  kind: PortKind;
  direction?: "input" | "output" | "bidirectional";
  interface?: {
    standard: string;
    definition?: string;
    metadata?: Record<string, unknown>;
  };
  position?: Vector3;
  normal?: Direction;
  description?: string;
}
export interface Endpoint {
  node: string;
  port: string;
}
export interface Connection {
  id: string;
  source: Endpoint;
  target: Endpoint;
  kind: PortKind;
  metadata?: Record<string, unknown>;
}
export interface Source {
  script: string;
  entrypoint?: string;
  language?: "python";
  length_unit?: string;
  timeout_seconds?: number;
  args?: Record<string, unknown>;
}
export interface Verification {
  status: VerificationStatus;
  evidence: string[];
  last_run_id?: string;
}
export interface Requirement {
  id: string;
  description: string;
  category?: string;
  metric?: string;
  adapter?: string;
  operator?: "<" | "<=" | ">" | ">=" | "==" | "!=";
  target?: Quantity;
  tolerance?: Quantity;
  verification?: Verification;
  metadata?: Record<string, unknown>;
}
export interface Variant {
  id: string;
  description?: string;
  parameter_overrides: Record<string, ParameterValue>;
}
export interface SpineNode {
  id: string;
  kind: NodeKind;
  description?: string;
  parameters?: Record<string, ParameterValue>;
  ports?: Port[];
  connections?: Connection[];
  source?: Source;
  transform?: Transform;
  variants?: Variant[];
  active_variant?: string;
  requirements?: Requirement[];
  verification?: Verification;
  children?: SpineNode[];
  metadata?: Record<string, unknown>;
}
export interface Spine {
  schema_version: 1;
  project: {
    name: string;
    description?: string;
    default_length_unit?: string;
    metadata?: Record<string, unknown>;
  };
  root: SpineNode;
  metadata?: Record<string, unknown>;
}
export interface Artifact {
  path: string;
  sha256: string;
  media_type: string;
  role: string;
}
export interface RequirementResult {
  requirement_id: string;
  node_id: string;
  status: VerificationStatus;
  actual?: Quantity;
  target?: Quantity;
  message: string;
  evidence: string[];
}
export interface SolverRun {
  schema_version: 1;
  run_id: string;
  run_type: "build" | "solver" | "optimization" | "measurement" | "hardware";
  adapter: string;
  adapter_version: string;
  status: RunStatus;
  verification_status: VerificationStatus;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  project: string;
  spine_sha256: string;
  workshop_sha256?: string;
  source_hashes: Record<string, string>;
  command: string[];
  inputs: Artifact[];
  outputs: Artifact[];
  metrics: Record<string, Quantity>;
  requirement_results: RequirementResult[];
  error?: string;
  metadata?: Record<string, unknown>;
}
export interface ValidationIssue {
  path: string;
  message: string;
  severity: "error" | "warning";
}
export interface ValidationReport {
  valid: boolean;
  node_count: number;
  spine_sha256: string;
  issues: ValidationIssue[];
}
export interface WorkshopValidationReport {
  valid: boolean;
  workshop_id?: string | null;
  workshop_sha256: string;
  fabrication_count: number;
  instrument_count: number;
  issues: ValidationIssue[];
}
export interface RunSummary {
  run_id: string;
  run_type?: string;
  adapter?: string;
  status: string;
  verification_status?: string;
  spine_sha256?: string;
  workshop_sha256?: string;
  created_at?: string;
  stale?: boolean;
  error?: string;
}
export interface Inspection {
  project: { name: string; description?: string };
  spine: Spine | null;
  validation: ValidationReport;
  runs: RunSummary[];
  latest_build?: RunSummary;
  latest_solver?: RunSummary;
  stale: boolean;
  artifacts: string[];
  adapters: string[];
  hardware_drivers?: string[];
}
export interface BuildResult {
  run_id: string;
  status: RunStatus;
  verification_status: VerificationStatus;
  artifacts: Artifact[];
  artifact_dir: string;
}
export interface SolverResult {
  run_id: string;
  build_run_id?: string | null;
  adapter: string;
  status: RunStatus;
  verification_status: VerificationStatus;
  backend?: ResolvedBackend;
  workshop_sha256?: string;
  metrics: Record<string, Quantity>;
  requirement_results: RequirementResult[];
  artifacts: Artifact[];
  metadata?: Record<string, unknown>;
}
export interface WorkshopEvaluationResult extends SolverResult {
  workshop_id?: string;
  workshop_name?: string;
  evaluation: Record<string, unknown>;
}
export interface TravelerStep {
  step_id: string;
  requirement_id: string;
  node_id: string;
  description: string;
  metric?: string;
  operator: "<" | "<=" | ">" | ">=" | "==" | "!=";
  target?: Quantity;
  tolerance?: Quantity;
  expected_unit?: string;
  instrument_id?: string;
  instrument_label?: string;
  instrument_kind?: string;
  instrument_tier: HardwareTier;
  instrument_resolution?: Quantity;
  instructions: string;
  safety_notes?: string;
}
export interface MeasurementTraveler {
  schema_version: 1;
  traveler_id: string;
  project: string;
  spine_sha256: string;
  workshop_id: string;
  workshop_sha256: string;
  created_at: string;
  steps: TravelerStep[];
  unassigned_requirements: Array<Record<string, unknown>>;
}
export interface TravelerReading {
  step_id: string;
  value?: Quantity;
  passed_manual_check?: boolean;
  skipped?: boolean;
  notes?: string;
}
export interface HumanApproval {
  approved: boolean;
  approver: string;
  reason: string;
  approved_at?: string;
}
export interface HardwareDriverInfo {
  name: string;
  version: string;
  tier: HardwareTier;
  supported_kinds: string[];
}
export interface HardwareExecutionResult {
  run_id: string;
  equipment_id: string;
  driver: string;
  tier: HardwareTier;
  operation: string;
  actuates_hardware: boolean;
  status: RunStatus;
  metrics: Record<string, Quantity>;
  artifacts: Artifact[];
  raw_response: Record<string, unknown>;
}

export const ENGINEERING_METHODS = [
  "eng_create_project",
  "eng_write_source",
  "eng_inspect",
  "eng_validate",
  "eng_build",
  "eng_run",
  "eng_get_run",
  "eng_update_node",
  "eng_list_adapters",
  "eng_probe_adapters",
  "eng_validate_workshop",
  "eng_evaluate_workshop",
  "eng_generate_traveler",
  "eng_ingest_traveler_readings",
  "eng_execute_hardware",
  "eng_list_hardware_drivers",
  "eng_cad_mcp_list_tools",
  "eng_cad_mcp_call_tool",
] as const;
export type CadMcpApprovalPolicy = "ask" | "auto" | "full" | "yolo";
export type EngineeringMethod = (typeof ENGINEERING_METHODS)[number];

/** Trusted host-composition identity for approval routing; never model or wire data. */
export interface EngineeringRequestScope {
  projectPath?: string;
  workspaceId?: string;
  threadId?: string;
  runId?: string;
}

export interface EngineeringRequestOptions {
  /** Cooperative cancellation for the request and any approval wait before dispatch. */
  signal?: AbortSignal;
  /** Trusted host-composition notification immediately before transport dispatch; never wire data. */
  onDispatch?: () => void;
  /** Trusted agent CAD MCP approval policy; stripped on public RPC. */
  cadMcpApprovalPolicy?: CadMcpApprovalPolicy;
  /** Authoritative agent/run scope. When present, model params cannot supply approval routing. */
  scope?: EngineeringRequestScope;
}

/** The only engineering command channel available to the UI. */
export interface EngineeringRpc {
  /**
   * The optional third argument keeps existing two-argument implementations source-compatible.
   * Cancellation cannot undo an already-dispatched subprocess or hardware side effect; its
   * outcome may be indeterminate and must be verified independently.
   */
  request<T = unknown>(
    method: EngineeringMethod,
    params: Record<string, unknown>,
    options?: EngineeringRequestOptions,
  ): Promise<T>;
}
export interface ProjectCreatedResult {
  project_path: string;
  spine_sha256: string;
  validation: ValidationReport;
}
export interface SourceWriteResult {
  path: string;
  sha256: string;
  byte_count: number;
  created: boolean;
}
export interface ProjectPathParams {
  project_path: string;
}
export interface CreateProjectParams extends ProjectPathParams {
  name: string;
  description?: string | null;
}
export interface WriteSourceParams extends ProjectPathParams {
  path: string;
  content: string;
  expected_sha256?: string | null;
}
export interface RunParams extends ProjectPathParams {
  adapter?: string;
  workshop_path?: string;
  backend?: ExecutionBackend;
  parameters?: Record<string, unknown>;
  force_build?: boolean;
}
export interface RunIdParams extends ProjectPathParams {
  run_id: string;
}
export interface UpdateNodeParams extends ProjectPathParams {
  node_id: string;
  patch: Record<string, unknown>;
}
