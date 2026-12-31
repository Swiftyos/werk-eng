import type {
  AgentLoopPort,
  ApprovalPort,
  MemoryPort,
  ThreadPort,
  WorkspacePort,
} from "@engbench/core";
import type {
  AgentRun,
  AgentSteerInput,
  AgentSteerResult,
  CadMcpApprovalPolicy,
  EngineeringMethod,
  EngineeringRpc,
  HostPushEvent,
} from "@engbench/protocol";
import type { MemoryScope } from "@engbench/protocol/host";
import type { LanguageModel, ModelMessage } from "ai";
import type { DataBackend } from "../storage/backend";
import type {
  EngineeringToolName,
  SolverAdapterId,
} from "./engineering-tools";
import type {
  DELEGATE_SPECIALIST_TOOL,
  EngineeringSpecialist,
} from "./specialists";
import type { ProjectFileToolName } from "./file-tools";
import type { ToolOutputToolName } from "./tool-output-store";

/** A persisted run also carries the routing information needed to resume it. */
export interface AgentRunRecord extends AgentRun {
  /** DataBackend record id; always equal to runId. */
  id: string;
  prompt: string;
  workspaceId: string;
  projectPath?: string;
  resumeFromSeq?: number;
  sourceRunId?: string;
}

export interface StoredAgentRun extends AgentRunRecord {
  rev: number;
}

export interface ModelToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
  /** Set when the SDK or host rejected the call before engineering execution. */
  validationError?: string;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ModelStep {
  text: string;
  toolCalls: ModelToolCall[];
  finishReason: string;
  usage: ModelUsage;
}

export type AgentToolName =
  | EngineeringToolName
  | typeof DELEGATE_SPECIALIST_TOOL
  | ProjectFileToolName
  | ToolOutputToolName;

export interface AgentToolDefinition {
  name: AgentToolName;
  description: string;
  /** JSON Schema sent to the model and enforced again by the host. */
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface ModelGenerateInput {
  model: LanguageModel;
  instructions: string;
  messages: readonly ModelMessage[];
  tools: readonly AgentToolDefinition[];
  abortSignal: AbortSignal;
  maxOutputTokens?: number;
  /** Optional streaming callback invoked for each assistant text chunk. */
  onTextDelta?: (delta: string) => void;
}

/** One provider call. Tool execution remains in the persistent host loop. */
export interface ModelAdapter {
  generate(input: ModelGenerateInput): Promise<ModelStep>;
}

export interface ModelResolveContext {
  run: AgentRunRecord;
  prompt: string;
  abortSignal: AbortSignal;
}

export type ModelResolver = (
  context: ModelResolveContext,
) => LanguageModel | Promise<LanguageModel>;

export interface EngineeringToolDefinition {
  /** Normalized `<domain>_<tool>` name exposed to the model. */
  name: EngineeringToolName;
  /** Underlying wire RPC `EngineeringMethod` dispatched on EngineeringRpc. */
  method: EngineeringMethod;
  /** When set, this tool is a scoped per-solver facade (`solver_<adapter>`) over `eng_run`. */
  solverAdapter?: SolverAdapterId;
  description: string;
  /** JSON Schema sent to the model and enforced again by the host. */
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface EngineeringToolCall {
  method: EngineeringMethod;
  input: Record<string, unknown>;
  projectPath: string;
  /** Informational only; authorization always derives from the trusted method definition. */
  readOnly: boolean;
  runId: string;
  threadId: string;
  workspaceId: string;
  abortSignal: AbortSignal;
  /** Trusted host-composition notification immediately before executor dispatch. */
  onDispatch?: () => void;
}

/** A narrow host executor. Unlike EngineeringRpc it also receives cancellation and run scope. */
export type EngineeringToolExecutor = (
  call: EngineeringToolCall,
) => Promise<unknown>;

export interface HistoryCheckpoint {
  version: 1;
  omittedMessages: number;
  omittedBytes: number;
  truncatedMessages: number;
  sha256: string;
  summary: string;
}

export interface PackedHistory {
  instructions: string;
  messages: ModelMessage[];
  checkpoint?: HistoryCheckpoint;
}

export interface HistoryPackInput {
  instructions: string;
  messages: readonly ModelMessage[];
  maxBytes: number;
  abortSignal: AbortSignal;
  run: AgentRunRecord;
}

export type HistoryCompactor = (
  input: HistoryPackInput,
) => PackedHistory | Promise<PackedHistory>;

export interface ObservationalMemory {
  /** Return additional instructions, or undefined when there is nothing to add. */
  beforeRun?(context: {
    run: AgentRunRecord;
    prompt: string;
    abortSignal: AbortSignal;
  }): string | undefined | Promise<string | undefined>;
  /** Explicitly awaited after a terminal run; no background timer is created. */
  afterRun?(context: {
    run: AgentRunRecord;
    abortSignal: AbortSignal;
  }): void | Promise<void>;
}

export interface AgentLoopOptions {
  threads: ThreadPort;
  backend: DataBackend;
  resolveModel: ModelResolver;
  /** Every exposed method must be listed here; there is no implicit write allowlist. */
  allowMethods: readonly EngineeringMethod[];
  /**
   * Optional per-solver allowlist. When provided and `eng_run` is in `allowMethods`,
   * exposes scoped `solver_<adapter>` tools instead of generic `solver_run`.
   */
  allowSolvers?: readonly SolverAdapterId[];
  /** Must be the approval-aware EngineeringSession.rpc, never a raw transport. */
  rpc?: EngineeringRpc;
  /** Alternative narrow executor. Writes require approvals when this form is used. */
  toolExecutor?: EngineeringToolExecutor;
  /** Trusted host policy for direct CAD MCP calls. Defaults to exact-input ask approval. */
  cadMcpApprovalPolicy?: CadMcpApprovalPolicy;
  memory?: MemoryPort;
  approvals?: ApprovalPort;
  workspaces?: Pick<WorkspacePort, "open"> &
    Partial<Pick<WorkspacePort, "list">>;
  /** Base directory for resolving relative project paths. Defaults to process.cwd(). */
  cwd?: string;
  modelAdapter?: ModelAdapter;
  compactor?: HistoryCompactor;
  observationalMemory?: ObservationalMemory;
  instructions?: string | ((run: AgentRunRecord) => string | Promise<string>);
  memoryScope?: (run: AgentRunRecord) => MemoryScope | Promise<MemoryScope>;
  memoryLimit?: number;
  maxSteps?: number;
  /** UTF-8 budget for instructions plus model messages, excluding tool schemas. Defaults to 800_000 (~200k tokens). */
  maxContextBytes?: number;
  /** Directory where large tool call outputs are spilled as files for targeted inspection. */
  toolOutputDir?: string;
  /** UTF-8 byte threshold above which a tool call response is spilled to a file. Defaults to 24_000. */
  maxInlineToolOutputBytes?: number;
  /** Cumulative provider-reported token budget across all steps in one run. */
  maxTokens?: number;
  maxOutputTokens?: number;
  now?: () => number;
  idGenerator?: () => string;
  /** Recover orphaned pending/running rows before the first new run/resume. */
  recoverOnStart?: boolean;
  /**
   * Enable the Chief Engineer orchestrator defaults (Chief Engineer instructions +
   * project-scoped engineering specialists via `delegate_specialist`).
   */
  chiefEngineer?: boolean;
  /**
   * Explicit project-scoped specialist roles exposed via `delegate_specialist`.
   * Each specialist strictly inherits this run's workspaceId and projectPath.
   */
  specialists?: readonly EngineeringSpecialist[];
  /**
   * Optional internal hook invoked when a run has created/bound its thread and is starting.
   * Used by parent orchestrator loops to publish the child specialist threadId immediately.
   */
  onRunStarted?: (info: {
    runId: string;
    threadId: string;
  }) => void | Promise<void>;
  /**
   * Optional internal hook invoked when a tool call starts or settles. Used by
   * parent orchestrator loops to stream live specialist sub-steps to the parent thread.
   */
  onToolActivity?: (activity: AgentToolActivity) => void | Promise<void>;
  /** Optional push event callback for real-time streaming, retries, and run transitions. */
  onEvent?: (event: HostPushEvent) => void;
  /** Optional runtime data directory used for restart-continuation state. */
  dataDir?: string;
}

export interface AgentToolActivity {
  runId: string;
  threadId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  status: "running" | "completed" | "failed";
  error?: string;
}

export interface AgentRuntime extends AgentLoopPort {
  steer(input: AgentSteerInput): Promise<AgentSteerResult>;
  getRun(runId: string): Promise<AgentRunRecord | undefined>;
  listRuns(threadId?: string): Promise<AgentRunRecord[]>;
  recoverInterrupted(reason?: string): Promise<AgentRunRecord[]>;
  prepareForRestart(): Promise<Array<{ threadId: string; runId: string }>>;
}
