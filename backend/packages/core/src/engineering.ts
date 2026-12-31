import type {
  AdapterAvailability,
  BuildResult,
  CreateProjectParams,
  EngineeringMethod,
  EngineeringRequestOptions,
  EngineeringRpc,
  ExecutionBackend,
  HardwareDriverInfo,
  HardwareExecutionResult,
  HumanApproval,
  Inspection,
  MeasurementTraveler,
  ProjectCreatedResult,
  SolverResult,
  SourceWriteResult,
  TravelerReading,
  UpdateNodeParams,
  ValidationReport,
  WriteSourceParams,
  WorkshopEvaluationResult,
  WorkshopValidationReport,
} from "@engbench/protocol";
import type { ApprovalAction, ApprovalPort, HostPorts } from "./host-ports.ts";
import { shouldAutoApproveCadMcp } from "./cad-mcp-policy.ts";
import { omit } from "./shared/object.ts";

export * from "./host-ports.ts";

/** Application use cases. No filesystem, Python, CAD, or solver imports belong here. */
export class EngineeringController {
  constructor(private readonly rpc: EngineeringRpc) {}

  request<T = unknown>(
    method: EngineeringMethod,
    params: Record<string, unknown>,
    options?: EngineeringRequestOptions,
  ): Promise<T> {
    return this.rpc.request<T>(method, params, options);
  }
  createProject(params: CreateProjectParams): Promise<ProjectCreatedResult> {
    return this.request<ProjectCreatedResult>(
      "eng_create_project",
      params as unknown as Record<string, unknown>,
    );
  }
  writeSource(params: WriteSourceParams): Promise<SourceWriteResult> {
    return this.request<SourceWriteResult>(
      "eng_write_source",
      params as unknown as Record<string, unknown>,
    );
  }
  inspect(projectPath: string): Promise<Inspection> {
    return this.request<Inspection>("eng_inspect", {
      project_path: projectPath,
    });
  }
  validate(projectPath: string): Promise<ValidationReport> {
    return this.request<ValidationReport>("eng_validate", {
      project_path: projectPath,
    });
  }
  build(projectPath: string): Promise<BuildResult> {
    return this.request<BuildResult>("eng_build", {
      project_path: projectPath,
    });
  }
  run(
    projectPath: string,
    adapter = "geometry_check",
    workshopPath?: string,
    options?: {
      backend?: ExecutionBackend;
      parameters?: Record<string, unknown>;
    },
  ): Promise<SolverResult> {
    const params: Record<string, unknown> = {
      project_path: projectPath,
      adapter,
    };
    if (workshopPath) params.workshop_path = workshopPath;
    if (options?.backend) params.backend = options.backend;
    if (options?.parameters) params.parameters = options.parameters;
    return this.request<SolverResult>("eng_run", params);
  }
  listAdapters(projectPath?: string): Promise<{ adapters: string[] }> {
    return this.request<{ adapters: string[] }>(
      "eng_list_adapters",
      projectPath ? { project_path: projectPath } : {},
    );
  }
  probeAdapters(
    projectPath?: string,
    backend: ExecutionBackend = "auto",
  ): Promise<{ adapters: AdapterAvailability[] }> {
    const params: Record<string, unknown> = { backend };
    if (projectPath) params.project_path = projectPath;
    return this.request<{ adapters: AdapterAvailability[] }>(
      "eng_probe_adapters",
      params,
    );
  }
  getRun(projectPath: string, runId: string) {
    return this.request("eng_get_run", {
      project_path: projectPath,
      run_id: runId,
    });
  }
  updateNode(params: UpdateNodeParams) {
    return this.request(
      "eng_update_node",
      params as unknown as Record<string, unknown>,
    );
  }
  validateWorkshop(workshopPath: string): Promise<WorkshopValidationReport> {
    return this.request<WorkshopValidationReport>("eng_validate_workshop", {
      workshop_path: workshopPath,
    });
  }
  evaluateWorkshop(
    projectPath: string,
    workshopPath: string,
    build = false,
  ): Promise<WorkshopEvaluationResult> {
    return this.request<WorkshopEvaluationResult>("eng_evaluate_workshop", {
      project_path: projectPath,
      workshop_path: workshopPath,
      build,
    });
  }
  generateTraveler(
    projectPath: string,
    workshopPath: string,
    nodeIds?: string[],
  ): Promise<{ traveler: MeasurementTraveler; artifact: unknown }> {
    const params: Record<string, unknown> = {
      project_path: projectPath,
      workshop_path: workshopPath,
    };
    if (nodeIds) params.node_ids = nodeIds;
    return this.request("eng_generate_traveler", params);
  }
  ingestTravelerReadings(
    projectPath: string,
    travelerId: string,
    readings: TravelerReading[],
    workshopPath?: string,
  ) {
    const params: Record<string, unknown> = {
      project_path: projectPath,
      traveler_id: travelerId,
      readings,
    };
    if (workshopPath) params.workshop_path = workshopPath;
    return this.request("eng_ingest_traveler_readings", params);
  }
  executeHardware(input: {
    projectPath: string;
    workshopPath: string;
    equipmentId: string;
    operation: string;
    parameters?: Record<string, unknown>;
    approval?: HumanApproval;
  }): Promise<HardwareExecutionResult> {
    const params: Record<string, unknown> = {
      project_path: input.projectPath,
      workshop_path: input.workshopPath,
      equipment_id: input.equipmentId,
      operation: input.operation,
    };
    if (input.parameters) params.parameters = input.parameters;
    if (input.approval) params.approval = input.approval;
    return this.request<HardwareExecutionResult>(
      "eng_execute_hardware",
      params,
    );
  }
  listHardwareDrivers(
    projectPath: string,
  ): Promise<{ drivers: HardwareDriverInfo[] }> {
    return this.request<{ drivers: HardwareDriverInfo[] }>(
      "eng_list_hardware_drivers",
      { project_path: projectPath },
    );
  }
}

export const WRITE_METHODS: ReadonlySet<EngineeringMethod> =
  new Set<EngineeringMethod>([
    "eng_create_project",
    "eng_write_source",
    "eng_build",
    "eng_run",
    "eng_update_node",
    "eng_evaluate_workshop",
    "eng_generate_traveler",
    "eng_ingest_traveler_readings",
    "eng_execute_hardware",
    "eng_cad_mcp_call_tool",
  ]);

function optionalScope(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** Stop waiting on cancellation while consuming any late fulfillment or rejection. */
function waitForAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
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

export type ApprovalFailureCode =
  | "denied"
  | "timeout"
  | "no_handler"
  | "invalid_input"
  | "missing_human_metadata"
  | "port_closed"
  | "handler_error";

export interface ApprovalAuthorizeDetailedOptions {
  signal?: AbortSignal;
  /** When true, also validate and return explicit human approval metadata (Tier A hardware). */
  requireHuman?: boolean;
}

export type ApprovalAuthorizationResult =
  | {
      allowed: true;
      humanApproval?: HumanApproval;
    }
  | {
      allowed: false;
      code: ApprovalFailureCode;
      reason?: string;
      revisedInput?: Record<string, unknown>;
    };

export interface DetailedApprovalPort extends ApprovalPort {
  authorizeDetailed?(
    action: ApprovalAction,
    options?: ApprovalAuthorizeDetailedOptions,
  ): Promise<ApprovalAuthorizationResult>;
}

export function formatApprovalFailure(
  method: string,
  result: Extract<ApprovalAuthorizationResult, { allowed: false }>,
): string {
  const subject =
    method === "eng_execute_hardware"
      ? `Hardware execution "${method}"`
      : `Engineering write "${method}"`;
  switch (result.code) {
    case "denied": {
      const reasonSuffix = result.reason ? `: ${result.reason}` : "";
      const revisionNote =
        result.revisedInput !== undefined
          ? " Approver supplied revisedInput that does not match the original arguments; adjust the tool arguments or ask the user how to proceed."
          : " Adjust the tool arguments or ask the user before retrying.";
      return `${subject} was not approved (denied)${reasonSuffix}.${revisionNote}`;
    }
    case "timeout":
      return `${subject} was not approved: approval request timed out waiting for a decision. You may retry when the user is ready.`;
    case "no_handler":
      return `${subject} was not approved: no approval handler is configured.`;
    case "invalid_input":
      return (
        `${subject} was not approved: invalid approval input` +
        (result.reason ? `: ${result.reason}` : ".")
      );
    case "missing_human_metadata":
      return (
        `${subject} was not approved: valid explicit human approval is required (approver identity and reason are required)` +
        (result.reason ? `: ${result.reason}` : ".")
      );
    case "port_closed":
      return `${subject} was not approved: approval port is closed.`;
    case "handler_error":
      return (
        `${subject} was not approved: approval handler failed` +
        (result.reason ? `: ${result.reason}` : ".")
      );
  }
}

export async function authorizeEngineeringAction(
  approvals: DetailedApprovalPort | undefined,
  action: ApprovalAction,
  options: { signal?: AbortSignal; hardware: boolean },
): Promise<{ humanApproval?: HumanApproval }> {
  const { signal, hardware } = options;
  if (!approvals) {
    throw new Error(
      "Engineering write was not approved: no approvals port is configured",
    );
  }
  if (approvals.authorizeDetailed) {
    const detailed = await waitForAbort(
      approvals.authorizeDetailed(action, {
        signal,
        requireHuman: hardware,
      }),
      signal,
    );
    signal?.throwIfAborted();
    if (!detailed.allowed) {
      throw new Error(formatApprovalFailure(action.method, detailed));
    }
    if (hardware) {
      const humanApproval = explicitHumanApproval(detailed.humanApproval);
      if (!humanApproval) {
        throw new Error(
          formatApprovalFailure(action.method, {
            allowed: false,
            code: "missing_human_metadata",
          }),
        );
      }
      return { humanApproval };
    }
    return {};
  }

  const allowed = await waitForAbort(
    approvals.authorize(action, { signal }),
    signal,
  );
  signal?.throwIfAborted();
  if (allowed !== true) {
    throw new Error(`Engineering write "${action.method}" was not approved`);
  }
  if (hardware) {
    if (!approvals.authorizeHuman) {
      throw new Error(
        "Hardware execution was not approved: no trusted human approval method is configured",
      );
    }
    const humanApproval = explicitHumanApproval(
      await waitForAbort(approvals.authorizeHuman(action, { signal }), signal),
    );
    signal?.throwIfAborted();
    if (!humanApproval) {
      throw new Error(
        "Hardware execution was not approved: valid explicit human approval is required",
      );
    }
    return { humanApproval };
  }
  return {};
}

/** Only a trusted port can supply an explicit, identified human hardware approval. */
export function explicitHumanApproval(
  value: unknown,
): HumanApproval | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.approved !== true ||
    typeof candidate.approver !== "string" ||
    !candidate.approver.trim() ||
    typeof candidate.reason !== "string" ||
    !candidate.reason.trim() ||
    (candidate.approved_at !== undefined &&
      (typeof candidate.approved_at !== "string" ||
        !candidate.approved_at.trim()))
  ) {
    return undefined;
  }
  return {
    approved: true,
    approver: candidate.approver,
    reason: candidate.reason,
    ...(candidate.approved_at !== undefined
      ? { approved_at: candidate.approved_at as string }
      : {}),
  };
}

/**
 * Cancel a pending transport without letting a later abort overtake a result that was
 * already fulfilled. Approval waits deliberately retain immediate fail-closed cancellation.
 */
function waitForTransport<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      action();
    };
    const abort = (): void => {
      queueMicrotask(() =>
        finish(() => reject(signal.reason ?? new Error("Cancelled"))),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
    if (signal.aborted) abort();
  });
}

/** A small host-loop composition seam for approvals, memory, threads, and bots. */
export class EngineeringSession {
  readonly rpc: EngineeringRpc;
  readonly agentRpc: EngineeringRpc;

  constructor(
    readonly controller: EngineeringController,
    private readonly ports: HostPorts = {},
  ) {
    const runRequest = async <T>(
      method: EngineeringMethod,
      params: Record<string, unknown>,
      options: EngineeringRequestOptions = {},
    ): Promise<T> => {
      const trustedAgent = Boolean(
        (options as { __trustedAgent?: boolean }).__trustedAgent,
      );
      const signal = options.signal;
      signal?.throwIfAborted();
      const hardware = method === "eng_execute_hardware";
      if (hardware && "approval" in params) {
        throw new Error(
          "Caller-supplied approval is forbidden for eng_execute_hardware",
        );
      }
      // Hardware input is snapshotted so the exact sanitized value authorized is dispatched.
      const write = WRITE_METHODS.has(method);
      const scope = options.scope;
      const requestParams =
        hardware || (scope && write) ? structuredClone(params) : params;
      let dispatchParams = requestParams;
      const projectPath = scope
        ? (optionalScope(scope.projectPath) ?? "")
        : String(requestParams.project_path ?? requestParams.projectPath ?? "");
      if (
        write &&
        scope?.projectPath !== undefined &&
        requestParams.project_path !== scope.projectPath
      ) {
        const rejected = String(requestParams.project_path ?? "");
        throw new Error(
          `Engineering write project_path "${rejected}" does not match the trusted run scope (allowed: "${scope.projectPath}"). Omit project_path to use the run project automatically.`,
        );
      }
      if (scope && write) {
        for (const key of [
          "workspace_id",
          "workspaceId",
          "thread_id",
          "threadId",
          "run_id",
          "runId",
          "projectPath",
        ])
          delete requestParams[key];
      }
      const trustedRun = Boolean(
        trustedAgent &&
        optionalScope(scope?.projectPath) &&
        optionalScope(scope?.runId),
      );
      const autoApproveCad = shouldAutoApproveCadMcp(
        method,
        requestParams,
        options.cadMcpApprovalPolicy,
        trustedRun,
      );
      if (write && !autoApproveCad) {
        const action: ApprovalAction = {
          method,
          projectPath,
          readOnly: false,
          input: requestParams,
          workspaceId: scope
            ? optionalScope(scope.workspaceId)
            : optionalScope(
                requestParams.workspace_id ?? requestParams.workspaceId,
              ),
          threadId: scope
            ? optionalScope(scope.threadId)
            : optionalScope(requestParams.thread_id ?? requestParams.threadId),
          runId: scope
            ? optionalScope(scope.runId)
            : optionalScope(requestParams.run_id ?? requestParams.runId),
        };
        const { humanApproval } = await authorizeEngineeringAction(
          this.ports.approvals,
          action,
          { signal, hardware },
        );
        if (hardware && humanApproval) {
          dispatchParams = { ...requestParams, approval: humanApproval };
        }
      }
      options.onDispatch?.();
      const result = await waitForTransport(
        this.controller.request<T>(method, dispatchParams, { signal }),
        signal,
      );
      if (write && this.ports.memory) {
        try {
          await waitForAbort(
            this.ports.memory.remember(
              method + " completed for " + projectPath,
              projectPath,
              { origin: "agent", actor: "agent:engineering-session" },
            ),
            signal,
          );
        } catch {
          // The transport already completed; bookkeeping must not invite duplicate side effects.
        }
      }
      return result;
    };
    this.agentRpc = {
      request: <T>(
        method: EngineeringMethod,
        params: Record<string, unknown>,
        options: EngineeringRequestOptions = {},
      ): Promise<T> =>
        runRequest<T>(method, params, {
          ...options,
          __trustedAgent: true,
        } as EngineeringRequestOptions),
    };
    // UI-facing RPC strips trusted scope and CAD policy options.
    this.rpc = {
      request: <T>(
        method: EngineeringMethod,
        params: Record<string, unknown>,
        options: EngineeringRequestOptions = {},
      ): Promise<T> => {
        const publicOptions = omit(
          options,
          "scope",
          "cadMcpApprovalPolicy",
          "onDispatch",
        );
        return runRequest<T>(method, params, publicOptions);
      },
    };
  }

  async dispatch(
    method:
      | "eng_create_project"
      | "eng_write_source"
      | "eng_build"
      | "eng_run"
      | "eng_update_node"
      | "eng_evaluate_workshop"
      | "eng_generate_traveler"
      | "eng_ingest_traveler_readings"
      | "eng_execute_hardware",
    projectPath: string,
    params: Record<string, unknown> = {},
    options?: EngineeringRequestOptions,
  ) {
    // The explicit argument is authoritative; untrusted params cannot redirect the write.
    return this.agentRpc.request(
      method,
      { ...params, project_path: projectPath },
      options,
    );
  }

  async askAgent(prompt: string, projectPath: string, threadId?: string) {
    if (!this.ports.agentLoop) throw new Error("No agent loop is attached");
    return this.ports.agentLoop.run({ prompt, projectPath, threadId });
  }
}

export function createEngineeringController(
  rpc: EngineeringRpc,
): EngineeringController {
  return new EngineeringController(rpc);
}
