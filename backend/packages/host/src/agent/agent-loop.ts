import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  classifyEmptyReply,
  contextOverflow,
  decideEmptyRetry,
  decideModelRetry,
  incompleteReplyFailure,
  MAX_MODEL_TRIES,
  MODEL_SILENCE_TIMEOUT_MS,
  sleepAbortable,
  SLOW_WAIT_MS,
  type ThreadPort,
} from "@engbench/core";
import {
  HOST_CONTINUATION_MESSAGES,
  HOST_PROTOCOL_VERSION,
  type AgentCancelInput,
  type AgentResumeInput,
  type AgentRunInput,
  type AgentRunIntent,
  type AgentRunStatus,
  type AgentSteerInput,
  type AgentSteerResult,
  type HostPushEvent,
  type ThreadEvent,
  type ThreadMessage,
  type ThreadRole,
} from "@engbench/protocol";
import { writePendingRestartResumes } from "../runtime/host-events";
import type { MemoryScope } from "@engbench/protocol/host";
import type { JSONValue, LanguageModel, ModelMessage } from "ai";
import { MAX_MEMORY_QUERY } from "../memory/validation";
import type { DataBackend } from "../storage/backend";
import { AiSdkModelAdapter } from "./ai-sdk-adapter";
import {
  abortable,
  errorMessage,
  engineeringToolDefinitions,
  expandSolverToolInput,
  extractAgentViewArgs,
  isRecord,
  jsonClone,
  methodForToolName,
  resolveToolExecutor,
  toolNameForMethod,
  validateToolInput,
} from "./engineering-tools";
import {
  assertToolPairing,
  closeUnansweredToolCalls,
  packHistory,
  validatePackedHistory,
} from "./history";
import { resolveAgentProjectScope } from "./project-scope";
import {
  buildChiefEngineerInstructions,
  CHIEF_ENGINEER_ORCHESTRATOR_METHODS,
  DELEGATE_SPECIALIST_TOOL,
  ENGINEERING_SPECIALISTS,
  isSpecialistDelegateTool,
  type EngineeringSpecialist,
} from "./specialists";
import {
  executeProjectFileTool,
  isProjectFileTool,
  projectFileToolDefinitions,
} from "./file-tools";
import {
  DEFAULT_MAX_INLINE_TOOL_OUTPUT_BYTES,
  DEFAULT_TOOL_OUTPUT_DIR,
  executeToolOutputTool,
  isToolOutputTool,
  resolveToolOutputToolName,
  spillToolOutputIfLarge,
  TOOL_OUTPUT_JSON_GET_TOOL,
  TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
  TOOL_OUTPUT_READ_LINES_TOOL,
  toolOutputToolDefinitions,
} from "./tool-output-store";
import { optimizeEngineeringToolResponse } from "./tool-response-optimizer";
import type {
  AgentLoopOptions,
  AgentRunRecord,
  AgentRuntime,
  AgentToolDefinition,
  EngineeringToolExecutor,
  ModelStep,
  ModelToolCall,
  StoredAgentRun,
} from "./types";

export const AGENT_RUN_COLLECTION = "agent.runs";
/** Default LLM context length in tokens across host agent loops. */
export const DEFAULT_CONTEXT_TOKENS = 200_000;
/** Default UTF-8 byte budget for instructions plus model messages (~200k tokens at 4 bytes/token). */
export const DEFAULT_MAX_CONTEXT_BYTES = DEFAULT_CONTEXT_TOKENS * 4;
const MODEL_MESSAGE = "agentModelMessage";
const RUN_ID = "agentRunId";
const TERMINAL = new Set<AgentRunStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
function memoryQueryFromPrompt(prompt: string): string {
  return Array.from(prompt.normalize("NFKC"))
    .slice(0, MAX_MEMORY_QUERY)
    .join("");
}

const CANCELLED_SIDE_EFFECT_NOTE =
  "Cancellation does not undo an already-dispatched subprocess or hardware side effect; " +
  "whether it took effect is indeterminate until independently verified.";

function cancellationDetail(reason: string): string {
  return reason + "; " + CANCELLED_SIDE_EFFECT_NOTE;
}

interface ActiveRun {
  threadId: string;
  controller: AbortController;
  done?: Promise<AgentRunRecord>;
}

interface PreparedRun {
  run: StoredAgentRun;
  turn: number;
  controller: AbortController;
  done: Promise<AgentRunRecord>;
}

type ThreadRecord = ThreadMessage | ThreadEvent;

interface ToolOutcome {
  ok: boolean;
  output?: unknown;
  error?: string;
}

/**
 * Persistent host-owned agent loop. The only engineering capability is the injected
 * session RPC/narrow executor; model providers never receive filesystem, shell, or UI tools.
 */
export class PersistentAgentLoop implements AgentRuntime {
  private readonly threads: ThreadPort;
  private readonly backend: DataBackend;
  private readonly resolveModel: AgentLoopOptions["resolveModel"];
  private readonly tools: readonly AgentToolDefinition[];
  private readonly specialists: ReadonlyMap<string, EngineeringSpecialist>;
  private readonly executeEngineering: EngineeringToolExecutor;
  private readonly options: AgentLoopOptions;
  private readonly adapter: NonNullable<AgentLoopOptions["modelAdapter"]>;
  private readonly compactor: NonNullable<AgentLoopOptions["compactor"]>;
  private readonly now: () => number;
  private readonly makeId: () => string;
  private readonly maxSteps: number;
  private readonly maxContextBytes: number;
  private readonly toolOutputDir: string;
  private readonly maxInlineToolOutputBytes: number;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly activeThreads = new Set<string>();
  private readonly activeSpecialistLoops = new Map<
    string,
    PersistentAgentLoop
  >();
  private readonly pendingSteers = new Map<
    string,
    Array<{ prompt: string; metadata?: Record<string, unknown> }>
  >();
  private readonly onEvent: ((event: HostPushEvent) => void) | undefined;
  private readonly dataDir: string | undefined;
  private abortedReason: string | undefined;
  private setupTail: Promise<void> = Promise.resolve();
  private recoveryPromise: Promise<AgentRunRecord[]> | undefined;

  constructor(options: AgentLoopOptions) {
    if (
      !options?.threads ||
      !options.backend ||
      typeof options.resolveModel !== "function"
    ) {
      throw new TypeError(
        "PersistentAgentLoop requires threads, backend, and resolveModel.",
      );
    }
    this.options = options;
    this.threads = options.threads;
    this.backend = options.backend;
    this.resolveModel = options.resolveModel;
    const configuredSpecialists =
      options.specialists ??
      (options.chiefEngineer ? ENGINEERING_SPECIALISTS : []);
    const specialistsMap = new Map<string, EngineeringSpecialist>();
    for (const specialist of configuredSpecialists) {
      if (!specialist.id.trim()) {
        throw new TypeError("Specialist id must be a non-empty string.");
      }
      if (specialistsMap.has(specialist.id)) {
        throw new TypeError("Duplicate specialist id: " + specialist.id);
      }
      specialistsMap.set(specialist.id, specialist);
    }
    this.specialists = specialistsMap;
    const chiefOrchestrator =
      Boolean(options.chiefEngineer) && specialistsMap.size > 0;
    const directMethods = chiefOrchestrator
      ? options.allowMethods.filter((method) =>
          CHIEF_ENGINEER_ORCHESTRATOR_METHODS.includes(method),
        )
      : options.allowMethods;
    const baseTools: AgentToolDefinition[] =
      directMethods.length > 0
        ? engineeringToolDefinitions(
            directMethods,
            !chiefOrchestrator && options.allowSolvers?.length
              ? { allowSolvers: options.allowSolvers }
              : undefined,
          )
        : [];
    if (specialistsMap.size > 0) {
      baseTools.push(
        delegateSpecialistToolDefinition([...specialistsMap.values()]),
      );
    }
    baseTools.push(...projectFileToolDefinitions());
    baseTools.push(...toolOutputToolDefinitions());
    this.tools = baseTools;
    this.executeEngineering = resolveToolExecutor(options);
    this.adapter = options.modelAdapter ?? new AiSdkModelAdapter();
    this.compactor = options.compactor ?? ((input) => packHistory(input));
    this.now = options.now ?? Date.now;
    this.makeId = options.idGenerator ?? randomUUID;
    this.maxSteps = positiveInteger(options.maxSteps ?? 16, "maxSteps");
    this.maxContextBytes = positiveInteger(
      options.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES,
      "maxContextBytes",
    );
    this.toolOutputDir = options.toolOutputDir ?? DEFAULT_TOOL_OUTPUT_DIR;
    this.maxInlineToolOutputBytes = positiveInteger(
      options.maxInlineToolOutputBytes ?? DEFAULT_MAX_INLINE_TOOL_OUTPUT_BYTES,
      "maxInlineToolOutputBytes",
    );
    this.onEvent = options.onEvent;
    this.dataDir = options.dataDir;
    if (options.maxTokens !== undefined)
      positiveInteger(options.maxTokens, "maxTokens");
    if (options.maxOutputTokens !== undefined)
      positiveInteger(options.maxOutputTokens, "maxOutputTokens");
    if (
      options.memoryLimit !== undefined &&
      (!Number.isInteger(options.memoryLimit) || options.memoryLimit < 0)
    ) {
      throw new RangeError("memoryLimit must be a non-negative integer.");
    }
  }

  async run(input: AgentRunInput): Promise<AgentRunRecord> {
    validateRunInput(input);
    await this.ensureRecovered();
    const specialist = await this.resolveDirectSpecialist(input.threadId);
    if (specialist && input.threadId) {
      const specialistLoop = this.createSpecialistLoop(specialist);
      this.activeSpecialistLoops.set(input.threadId, specialistLoop);
      try {
        return await specialistLoop.run(input);
      } finally {
        if (this.activeSpecialistLoops.get(input.threadId) === specialistLoop) {
          this.activeSpecialistLoops.delete(input.threadId);
        }
      }
    }
    const prepared = await this.serializeSetup(() => this.prepareRun(input));
    return prepared.done;
  }

  async resume(input: AgentResumeInput): Promise<AgentRunRecord> {
    validateResumeInput(input);
    await this.ensureRecovered();
    const specialist = await this.resolveDirectSpecialist(input.threadId);
    if (specialist) {
      const specialistLoop = this.createSpecialistLoop(specialist);
      this.activeSpecialistLoops.set(input.threadId, specialistLoop);
      try {
        return await specialistLoop.resume(input);
      } finally {
        if (this.activeSpecialistLoops.get(input.threadId) === specialistLoop) {
          this.activeSpecialistLoops.delete(input.threadId);
        }
      }
    }
    const prepared = await this.serializeSetup(() => this.prepareResume(input));
    return prepared.done;
  }

  async steer(input: AgentSteerInput): Promise<AgentSteerResult> {
    if (
      !input ||
      typeof input.threadId !== "string" ||
      !input.threadId.trim()
    ) {
      throw new TypeError("steer requires a threadId.");
    }
    if (typeof input.prompt !== "string" || !input.prompt.trim()) {
      throw new TypeError("steer requires a non-empty prompt.");
    }
    let activeRunId: string | undefined;
    for (const [runId, active] of this.activeRuns.entries()) {
      if (active.threadId === input.threadId) {
        if (!input.runId || input.runId === runId) {
          activeRunId = runId;
          break;
        }
      }
    }
    if (!activeRunId) {
      return { accepted: false, queued: false };
    }
    const queue = this.pendingSteers.get(input.threadId) ?? [];
    queue.push({
      prompt: input.prompt.trim(),
      ...(input.metadata
        ? { metadata: jsonClone(input.metadata, "steer metadata") }
        : {}),
    });
    this.pendingSteers.set(input.threadId, queue);
    this.onEvent?.({
      type: "agent.status",
      threadId: input.threadId,
      runId: activeRunId,
      status: "steered",
      message: "Steering message queued for next step",
    });
    return { accepted: true, runId: activeRunId, queued: true };
  }

  async prepareForRestart(): Promise<
    Array<{ threadId: string; runId: string }>
  > {
    const entries = [...this.activeRuns.entries()].map(([runId, active]) => ({
      threadId: active.threadId,
      runId,
      interruptedAt: this.now(),
    }));
    if (this.dataDir) {
      await writePendingRestartResumes(this.dataDir, entries).catch(
        () => undefined,
      );
    }
    for (const entry of entries) {
      const active = this.activeRuns.get(entry.runId);
      active?.controller.abort(new Error("Interrupted for app restart"));
      await active?.done?.catch(() => undefined);
    }
    return entries.map(({ threadId, runId }) => ({ threadId, runId }));
  }

  async cancel(input: AgentCancelInput): Promise<AgentRunRecord> {
    if (!input || typeof input.threadId !== "string" || !input.threadId) {
      throw new TypeError("cancel requires a threadId.");
    }
    if (
      input.runId !== undefined &&
      (typeof input.runId !== "string" || !input.runId)
    ) {
      throw new TypeError("runId must be a non-empty string.");
    }
    const activeSpecialist = this.activeSpecialistLoops.get(input.threadId);
    if (activeSpecialist) {
      return activeSpecialist.cancel(input);
    }
    const stored = input.runId
      ? await this.requiredRun(input.runId)
      : await this.latestRun(input.threadId);
    if (!stored)
      throw new Error("Agent run not found for thread: " + input.threadId);
    if (stored.threadId !== input.threadId)
      throw new Error("Agent run belongs to a different thread.");
    if (TERMINAL.has(stored.status)) return publicRun(stored);

    const reason = input.reason ?? "Cancelled by host";
    const active = this.activeRuns.get(stored.runId);
    active?.controller.abort(new Error(reason));
    // The executing host persists the aborted call/result and terminal event. Waiting
    // avoids racing a duplicate recovery result into the append-only thread.
    if (active?.done) return active.done;
    const records = await this.readRecords(stored.threadId);
    const turn = records.at(-1)?.turn ?? 1;
    const detail = cancellationDetail(reason);
    await this.closePersistedUnanswered(
      stored.threadId,
      stored.runId,
      "cancelled",
      turn,
      detail,
    );
    const finished = await this.finalize(stored.runId, "cancelled", {
      error: detail,
    });
    return finished;
  }

  async getRun(runId: string): Promise<AgentRunRecord | undefined> {
    if (typeof runId !== "string" || !runId)
      throw new TypeError("runId must be a non-empty string.");
    await this.ensureRecovered();
    const run = await this.findRun(runId);
    return run ? publicRun(run) : undefined;
  }

  async listRuns(threadId?: string): Promise<AgentRunRecord[]> {
    await this.ensureRecovered();
    const runs = await this.loadRuns();
    return runs
      .filter((run) => threadId === undefined || run.threadId === threadId)
      .sort(
        (a, b) => a.createdAt - b.createdAt || a.runId.localeCompare(b.runId),
      )
      .map(publicRun);
  }

  /** Explicit crash recovery; safe to call repeatedly and never deletes thread history. */
  async recoverInterrupted(
    reason = "Host reopened with a stale agent run",
  ): Promise<AgentRunRecord[]> {
    const stale = (await this.loadRuns()).filter(
      (run) =>
        (run.status === "pending" || run.status === "running") &&
        !this.activeRuns.has(run.runId),
    );
    const recovered: AgentRunRecord[] = [];
    for (const run of stale) {
      // A cancellation/winning transition may have happened since the scan.
      const current = await this.requiredRun(run.runId);
      if (current.status !== "pending" && current.status !== "running")
        continue;
      if (this.activeRuns.has(current.runId)) continue;
      const records = await this.readRecords(current.threadId);
      const turn = records.at(-1)?.turn ?? 1;
      await this.closePersistedUnanswered(
        current.threadId,
        current.runId,
        "interrupted",
        turn,
        reason,
      );
      await this.threads.recover({
        threadId: current.threadId,
        strategy: "mark-idle",
        reason,
      });
      recovered.push(
        await this.finalize(current.runId, "interrupted", { error: reason }),
      );
    }
    return recovered;
  }

  private async ensureRecovered(): Promise<void> {
    if (this.options.recoverOnStart === false) return;
    if (!this.recoveryPromise) {
      this.recoveryPromise = this.recoverInterrupted().catch((error) => {
        this.recoveryPromise = undefined;
        throw error;
      });
    }
    await this.recoveryPromise;
  }

  private serializeSetup<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.setupTail.then(operation, operation);
    this.setupTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async prepareRun(input: AgentRunInput): Promise<PreparedRun> {
    const runId = this.makeId();
    let threadId = input.threadId;
    let turn = 1;
    const thread = threadId ? await this.threads.get(threadId) : undefined;
    if (threadId && !thread) throw new Error("Thread not found: " + threadId);
    if (thread && this.activeThreads.has(thread.id)) {
      throw new Error("An agent run is already active on this thread.");
    }
    const scope = await resolveAgentProjectScope({
      ...(thread ? { thread } : {}),
      workspaceId: input.workspaceId,
      projectPath: input.projectPath,
      workspaces: this.options.workspaces,
      cwd: this.options.cwd,
    });
    let workspaceId = scope.workspaceId;
    const projectPath = scope.projectPath;

    if (thread) {
      const records = await this.readRecords(thread.id);
      turn = (records.at(-1)?.turn ?? 0) + 1;
      await this.threads.append({
        threadId: thread.id,
        role: "user",
        content: input.prompt,
        turn,
        metadata: {
          [RUN_ID]: runId,
          [MODEL_MESSAGE]: { role: "user", content: input.prompt },
        },
      });
    } else {
      if (!workspaceId) {
        throw new TypeError(
          "A workspaceId is required when no WorkspacePort can resolve projectPath.",
        );
      }
      const started = await this.threads.start({
        workspaceId,
        ...(projectPath !== undefined ? { projectPath } : {}),
        title: input.prompt.trim().slice(0, 80) || "Agent run",
        prompt: input.prompt,
        metadata: {
          ...structuredClone(input.metadata ?? {}),
          ...(projectPath !== undefined ? { projectPath } : {}),
          [RUN_ID]: runId,
        },
      });
      threadId = started.id;
      workspaceId = started.workspaceId;
    }

    const timestamp = this.timestamp();
    const runMetadata: Record<string, unknown> = {
      ...(input.metadata !== undefined
        ? jsonClone(input.metadata, "run metadata")
        : {}),
      ...(input.intent ? { intent: input.intent } : {}),
      ...(input.condense || input.intent === "condense"
        ? { condense: true }
        : {}),
    };
    const stored: StoredAgentRun = {
      version: HOST_PROTOCOL_VERSION,
      id: runId,
      runId,
      threadId: threadId!,
      workspaceId: workspaceId!,
      ...(projectPath !== undefined ? { projectPath } : {}),
      ...(input.resumeFromSeq !== undefined
        ? { resumeFromSeq: input.resumeFromSeq }
        : {}),
      prompt: input.prompt,
      status: "pending",
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(Object.keys(runMetadata).length > 0 ? { metadata: runMetadata } : {}),
      rev: 1,
    };
    await this.backend.write({ [AGENT_RUN_COLLECTION]: { put: [stored] } });
    this.onEvent?.({ type: "agent.run", run: publicRun(stored) });
    await this.emit(stored, turn, "agent.run.pending", "Agent run pending", {
      status: "pending",
      ...(input.intent ? { intent: input.intent } : {}),
    });
    if (this.options.onRunStarted) {
      await Promise.resolve(
        this.options.onRunStarted({
          runId: stored.runId,
          threadId: stored.threadId,
        }),
      ).catch(() => undefined);
    }
    return this.activate(stored, turn);
  }

  private async prepareResume(input: AgentResumeInput): Promise<PreparedRun> {
    const thread = await this.threads.get(input.threadId);
    if (!thread) throw new Error("Thread not found: " + input.threadId);
    if (this.activeThreads.has(input.threadId))
      throw new Error("An agent run is already active on this thread.");
    const source = input.runId
      ? await this.requiredRun(input.runId)
      : await this.latestRun(input.threadId);
    if (input.runId && !source)
      throw new Error("Agent run not found: " + input.runId);
    if (source && source.threadId !== input.threadId)
      throw new Error("Source run belongs to another thread.");
    if (source && this.activeRuns.has(source.runId))
      throw new Error("Cannot resume a currently active run.");
    const scope = await resolveAgentProjectScope({
      thread,
      projectPath: source?.projectPath,
      workspaces: this.options.workspaces,
      cwd: this.options.cwd,
    });

    const records = await this.readRecords(input.threadId);
    const latestTurn = records.at(-1)?.turn ?? 1;
    const runId = this.makeId();
    const intent: AgentRunIntent | undefined = input.intent;
    const defaultContinuation =
      intent && intent !== "normal"
        ? HOST_CONTINUATION_MESSAGES[intent]
        : undefined;
    const effectivePrompt = input.prompt ?? defaultContinuation;
    const prompt =
      effectivePrompt ?? source?.prompt ?? lastUserText(records) ?? "Continue";
    const turn = effectivePrompt === undefined ? latestTurn : latestTurn + 1;
    if (effectivePrompt !== undefined) {
      await this.threads.append({
        threadId: input.threadId,
        role: "user",
        content: effectivePrompt,
        turn,
        metadata: {
          [RUN_ID]: runId,
          ...(intent ? { intent } : {}),
          [MODEL_MESSAGE]: { role: "user", content: effectivePrompt },
        },
      });
    }
    // Close orphaned calls before selecting a resume suffix, so the suffix can be
    // expanded to a valid tool-call/result boundary without losing evidence.
    await this.closePersistedUnanswered(
      input.threadId,
      undefined,
      "interrupted",
      latestTurn,
      "Interrupted before resume",
    );

    const timestamp = this.timestamp();
    const stored: StoredAgentRun = {
      version: HOST_PROTOCOL_VERSION,
      id: runId,
      runId,
      threadId: input.threadId,
      workspaceId: scope.workspaceId ?? thread.workspaceId,
      ...(scope.projectPath !== undefined
        ? { projectPath: scope.projectPath }
        : {}),
      ...(input.fromSeq !== undefined ? { resumeFromSeq: input.fromSeq } : {}),
      ...(source ? { sourceRunId: source.runId } : {}),
      prompt,
      status: "pending",
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(() => {
        const merged: Record<string, unknown> = {
          ...(source?.metadata !== undefined
            ? jsonClone(source.metadata, "run metadata")
            : {}),
          ...(intent ? { intent } : {}),
          ...(input.condense || intent === "condense"
            ? { condense: true }
            : {}),
        };
        return Object.keys(merged).length > 0 ? { metadata: merged } : {};
      })(),
      rev: 1,
    };
    await this.backend.write({ [AGENT_RUN_COLLECTION]: { put: [stored] } });
    this.onEvent?.({ type: "agent.run", run: publicRun(stored) });
    await this.emit(stored, turn, "agent.run.pending", "Agent resume pending", {
      status: "pending",
      ...(intent ? { intent } : {}),
      ...(source ? { sourceRunId: source.runId } : {}),
      ...(input.fromSeq !== undefined ? { fromSeq: input.fromSeq } : {}),
    });
    return this.activate(stored, turn);
  }

  private cancelAllActive(reason: string): Promise<void> {
    this.abortedReason = reason;
    const entries = [...this.activeRuns.entries()];
    if (entries.length === 0) return Promise.resolve();
    return Promise.all(
      entries.map(([runId, active]) =>
        this.cancel({
          threadId: active.threadId,
          runId,
          reason,
        }).catch(() => undefined),
      ),
    ).then(() => undefined);
  }

  private activate(run: StoredAgentRun, turn: number): PreparedRun {
    const controller = new AbortController();
    if (this.abortedReason !== undefined) {
      controller.abort(new Error(this.abortedReason));
    }
    const active: ActiveRun = { threadId: run.threadId, controller };
    this.activeRuns.set(run.runId, active);
    this.activeThreads.add(run.threadId);
    const done = this.execute(run, turn, controller).finally(() => {
      this.activeRuns.delete(run.runId);
      this.activeThreads.delete(run.threadId);
    });
    active.done = done;
    // Avoid an unhandled rejection if a host cancels and only inspects the persisted row.
    void done.catch(() => undefined);
    return { run, turn, controller, done };
  }

  private async execute(
    initial: StoredAgentRun,
    turn: number,
    controller: AbortController,
  ): Promise<AgentRunRecord> {
    let run = initial;
    let messages: ModelMessage[] = [];
    try {
      const running = await this.transition(run.runId, "running");
      if (running.status !== "running") return publicRun(running);
      run = running;
      await this.emit(run, turn, "agent.run.running", "Agent run running", {
        status: "running",
      });
      controller.signal.throwIfAborted();

      messages = await abortable(this.loadModelHistory(run), controller.signal);
      let instructions = await abortable(
        this.buildInstructions(run, controller.signal, turn),
        controller.signal,
      );
      controller.signal.throwIfAborted();
      const model = await abortable(
        Promise.resolve(
          this.resolveModel({
            run: publicRun(run),
            prompt: run.prompt,
            abortSignal: controller.signal,
          }),
        ),
        controller.signal,
      );
      validateLanguageModel(model);
      let totalTokens = 0;
      const emittedCheckpoints = new Set<string>();
      let forceCondenseNextStep = run.metadata?.condense === true;

      for (let step = 0; step < this.maxSteps; step++) {
        controller.signal.throwIfAborted();
        await this.drainPendingSteers(run, turn, messages);

        const stepMaxBytes = forceCondenseNextStep
          ? Math.max(16_384, Math.floor(this.maxContextBytes * 0.45))
          : this.maxContextBytes;
        if (forceCondenseNextStep) {
          this.onEvent?.({
            type: "agent.status",
            threadId: run.threadId,
            runId: run.runId,
            status: "condensing",
            message: "Condensing conversation context…",
          });
          forceCondenseNextStep = false;
        }
        const packInput = {
          instructions,
          messages,
          maxBytes: stepMaxBytes,
          abortSignal: controller.signal,
          run: publicRun(run),
        };
        const packed = validatePackedHistory(
          packInput,
          await abortable(
            Promise.resolve(this.compactor(packInput)),
            controller.signal,
          ),
        );
        messages = packed.messages;
        instructions = packed.instructions;
        if (
          packed.checkpoint &&
          !emittedCheckpoints.has(packed.checkpoint.sha256)
        ) {
          emittedCheckpoints.add(packed.checkpoint.sha256);
          await this.emit(
            run,
            turn,
            "agent.context.compacted",
            "Model context compacted",
            {
              checkpoint: jsonClone(packed.checkpoint, "checkpoint"),
              step,
            },
          );
        }

        controller.signal.throwIfAborted();
        let generated: ModelStep;
        try {
          generated = await this.generateStepWithRecovery({
            model,
            instructions,
            messages,
            run,
            step,
            signal: controller.signal,
          });
        } catch (stepError) {
          if (!controller.signal.aborted && contextOverflow(stepError)) {
            this.onEvent?.({
              type: "agent.status",
              threadId: run.threadId,
              runId: run.runId,
              status: "condensing",
              message:
                "Context limit reached; condensing history and retrying…",
            });
            const condensedInput = {
              instructions,
              messages,
              maxBytes: Math.max(
                16_384,
                Math.floor(this.maxContextBytes * 0.45),
              ),
              abortSignal: controller.signal,
              run: publicRun(run),
            };
            const condensed = validatePackedHistory(
              condensedInput,
              await abortable(
                Promise.resolve(this.compactor(condensedInput)),
                controller.signal,
              ),
            );
            messages = condensed.messages;
            instructions = condensed.instructions;
            if (
              condensed.checkpoint &&
              !emittedCheckpoints.has(condensed.checkpoint.sha256)
            ) {
              emittedCheckpoints.add(condensed.checkpoint.sha256);
              await this.emit(
                run,
                turn,
                "agent.context.compacted",
                "Model context compacted after overflow",
                {
                  checkpoint: jsonClone(condensed.checkpoint, "checkpoint"),
                  step,
                  overflow: true,
                },
              );
            }
            generated = await this.generateStepWithRecovery({
              model,
              instructions,
              messages,
              run,
              step,
              signal: controller.signal,
            });
          } else {
            throw stepError;
          }
        }
        controller.signal.throwIfAborted();
        if (
          typeof generated.text !== "string" ||
          !Array.isArray(generated.toolCalls)
        ) {
          throw new TypeError("Model adapter returned an invalid step.");
        }
        totalTokens += generated.usage.totalTokens;
        if (!Number.isFinite(totalTokens) || totalTokens < 0)
          throw new TypeError("Invalid cumulative token usage.");

        if (generated.text) {
          const assistant: ModelMessage = {
            role: "assistant",
            content: generated.text,
          };
          await this.appendModel(run, turn, assistant);
          messages.push(assistant);
        }

        const budgetError =
          this.options.maxTokens !== undefined &&
          totalTokens > this.options.maxTokens
            ? "Token budget exceeded: " +
              totalTokens +
              " > " +
              this.options.maxTokens
            : undefined;
        if (budgetError) {
          for (const call of generated.toolCalls) {
            await this.persistCall(run, turn, call, messages);
            await this.persistResult(
              run,
              turn,
              call,
              { ok: false, error: budgetError },
              messages,
            );
          }
          throw new Error(budgetError);
        }

        if (generated.toolCalls.length === 0) {
          const drainedAfterReply = await this.drainPendingSteers(
            run,
            turn,
            messages,
          );
          if (drainedAfterReply > 0) {
            continue;
          }
          if (!generated.text.trim()) {
            throw new Error("Model returned no final text or tool calls.");
          }
          if (generated.finishReason !== "stop") {
            const incomplete = incompleteReplyFailure(generated.finishReason);
            throw new Error(
              incomplete?.message ??
                "Model finished without a final response: " +
                  generated.finishReason,
            );
          }
          return await this.finalize(run.runId, "completed", {
            output: generated.text,
          });
        }

        if (
          ["error", "content-filter", "length"].includes(generated.finishReason)
        ) {
          const reason =
            "Model finished with " +
            generated.finishReason +
            " during tool calling.";
          for (const call of generated.toolCalls) {
            await this.persistCall(run, turn, call, messages);
            await this.persistResult(
              run,
              turn,
              call,
              { ok: false, error: reason },
              messages,
            );
          }
          throw new Error(reason);
        }

        let callIndex = 0;
        while (callIndex < generated.toolCalls.length) {
          controller.signal.throwIfAborted();
          const firstCall = generated.toolCalls[callIndex]!;
          if (isSpecialistDelegateTool(firstCall.toolName)) {
            const batch: ModelToolCall[] = [firstCall];
            while (
              callIndex + batch.length < generated.toolCalls.length &&
              isSpecialistDelegateTool(
                generated.toolCalls[callIndex + batch.length]!.toolName,
              )
            ) {
              batch.push(generated.toolCalls[callIndex + batch.length]!);
            }
            if (batch.length > 1) {
              await this.persistCallBatch(run, turn, batch, messages);
              let persistQueue: Promise<void> = Promise.resolve();
              await Promise.all(
                batch.map(async (call) => {
                  const outcome = await this.executeTool(
                    call,
                    run,
                    turn,
                    controller.signal,
                  );
                  const next = persistQueue.then(() =>
                    this.persistResult(run, turn, call, outcome, messages),
                  );
                  persistQueue = next.catch(() => undefined);
                  await next;
                }),
              );
              callIndex += batch.length;
              continue;
            }
          }
          await this.persistCall(run, turn, firstCall, messages);
          const outcome = await this.executeTool(
            firstCall,
            run,
            turn,
            controller.signal,
          );
          await this.persistResult(run, turn, firstCall, outcome, messages);
          callIndex += 1;
        }
      }
      throw new Error("Maximum model steps exceeded: " + this.maxSteps);
    } catch (error) {
      const cancelled = controller.signal.aborted;
      const reason = cancelled
        ? cancellationDetail(errorMessage(controller.signal.reason ?? error))
        : errorMessage(error);
      try {
        await this.closePersistedUnanswered(
          run.threadId,
          run.runId,
          cancelled ? "cancelled" : "failed",
          turn,
          reason,
        );
      } catch {
        // Preserve the original model/tool error; persisted calls remain visible for recovery.
      }
      return this.finalize(run.runId, cancelled ? "cancelled" : "failed", {
        error: reason,
      });
    }
  }

  private async drainPendingSteers(
    run: StoredAgentRun,
    turn: number,
    messages: ModelMessage[],
  ): Promise<number> {
    const queued = this.pendingSteers.get(run.threadId);
    if (!queued || queued.length === 0) return 0;
    this.pendingSteers.delete(run.threadId);
    for (const item of queued) {
      const steeredMessage: ModelMessage = {
        role: "user",
        content: item.prompt,
      };
      await this.threads.append({
        threadId: run.threadId,
        role: "user",
        content: item.prompt,
        turn,
        metadata: {
          ...(item.metadata ?? {}),
          steered: true,
          [RUN_ID]: run.runId,
          [MODEL_MESSAGE]: steeredMessage,
        },
      });
      messages.push(steeredMessage);
    }
    return queued.length;
  }

  private async generateStepWithRecovery(params: {
    model: LanguageModel;
    instructions: string;
    messages: readonly ModelMessage[];
    run: StoredAgentRun;
    step: number;
    signal: AbortSignal;
  }): Promise<ModelStep> {
    const { model, instructions, run, step, signal } = params;
    let workingMessages = [...params.messages];
    let emptyRetries = 0;

    while (true) {
      signal.throwIfAborted();
      const generated = await this.callModelWithRetries({
        model,
        instructions,
        messages: workingMessages,
        run,
        step,
        signal,
      });

      if (
        generated.toolCalls.length === 0 &&
        (!generated.text.trim() || generated.finishReason !== "stop")
      ) {
        const emptyKind = classifyEmptyReply(generated.finishReason);
        if (
          emptyKind !== "safety" &&
          (!generated.text.trim() || emptyKind !== "empty")
        ) {
          const decision = decideEmptyRetry(
            generated.finishReason,
            emptyRetries,
            { hadReasoning: false },
          );
          if (decision.retry) {
            emptyRetries += 1;
            this.onEvent?.({
              type: "agent.status",
              threadId: run.threadId,
              runId: run.runId,
              status: "retrying",
              message:
                emptyKind === "malformed"
                  ? "Retrying malformed tool call…"
                  : emptyKind === "error"
                    ? "Retrying after stream error…"
                    : "Retrying empty model response…",
              attempt: emptyRetries + 1,
              maxAttempts: 3,
              retryDelayMs: decision.delayMs,
            });
            if (decision.delayMs > 0) {
              await sleepAbortable(decision.delayMs, signal);
            }
            if (decision.hint) {
              workingMessages = [
                ...workingMessages,
                { role: "user", content: decision.hint },
              ];
            }
            continue;
          }
        }
      }

      return generated;
    }
  }

  private async callModelWithRetries(params: {
    model: LanguageModel;
    instructions: string;
    messages: readonly ModelMessage[];
    run: StoredAgentRun;
    step: number;
    signal: AbortSignal;
  }): Promise<ModelStep> {
    const { model, instructions, messages, run, step, signal } = params;
    const firstAttemptAt = this.now();
    let maxAttempts = MAX_MODEL_TRIES;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      signal.throwIfAborted();
      const attemptStartedAt = this.now();
      let receivedAnyOutput = false;
      let slowWaitTimer: ReturnType<typeof setTimeout> | undefined;
      let silenceTimer: ReturnType<typeof setTimeout> | undefined;
      const attemptController = new AbortController();
      const onParentAbort = () =>
        attemptController.abort(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", onParentAbort, { once: true });

      const resetSilenceTimer = () => {
        if (silenceTimer) clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => {
          attemptController.abort(
            new Error(
              "Model remained silent for " +
                Math.round(MODEL_SILENCE_TIMEOUT_MS / 1000) +
                "s",
            ),
          );
        }, MODEL_SILENCE_TIMEOUT_MS);
        if (typeof silenceTimer === "object" && "unref" in silenceTimer) {
          silenceTimer.unref();
        }
      };

      if (attempt === 1) {
        this.onEvent?.({
          type: "agent.status",
          threadId: run.threadId,
          runId: run.runId,
          status: "thinking",
        });
        slowWaitTimer = setTimeout(() => {
          if (!receivedAnyOutput && !attemptController.signal.aborted) {
            this.onEvent?.({
              type: "agent.status",
              threadId: run.threadId,
              runId: run.runId,
              status: "waiting",
              message: "Waiting for model response…",
            });
          }
        }, SLOW_WAIT_MS);
        if (typeof slowWaitTimer === "object" && "unref" in slowWaitTimer) {
          slowWaitTimer.unref();
        }
      }
      resetSilenceTimer();

      try {
        const result = await abortable(
          this.adapter.generate({
            model,
            instructions,
            messages,
            tools: this.tools,
            abortSignal: attemptController.signal,
            ...(this.options.maxOutputTokens !== undefined
              ? { maxOutputTokens: this.options.maxOutputTokens }
              : {}),
            ...(this.onEvent
              ? {
                  onTextDelta: (delta: string) => {
                    resetSilenceTimer();
                    if (!receivedAnyOutput) {
                      receivedAnyOutput = true;
                      this.onEvent?.({
                        type: "agent.status",
                        threadId: run.threadId,
                        runId: run.runId,
                        status: "streaming",
                      });
                    }
                    this.onEvent?.({
                      type: "agent.delta",
                      threadId: run.threadId,
                      runId: run.runId,
                      step,
                      delta,
                    });
                  },
                }
              : {}),
          }),
          attemptController.signal,
        );
        return result;
      } catch (error) {
        if (signal.aborted) throw error;
        const now = this.now();
        const decision = decideModelRetry(error, {
          tries: attempt,
          received: receivedAnyOutput,
          attemptMs: Math.max(0, now - attemptStartedAt),
          elapsedMs: Math.max(0, now - firstAttemptAt),
          maxAttempts,
        });
        if (!decision.retry || attempt >= maxAttempts) {
          throw error;
        }
        if (decision.maxAttempts !== undefined) {
          maxAttempts = Math.min(maxAttempts, decision.maxAttempts);
        }
        this.onEvent?.({
          type: "agent.status",
          threadId: run.threadId,
          runId: run.runId,
          status: "retrying",
          message: decision.reason
            ? "Retrying (" + decision.reason + ")…"
            : "Retrying model call…",
          attempt: attempt + 1,
          maxAttempts,
          retryDelayMs: decision.delayMs,
        });
        if (decision.delayMs > 0) {
          await sleepAbortable(decision.delayMs, signal);
        }
      } finally {
        if (slowWaitTimer) clearTimeout(slowWaitTimer);
        if (silenceTimer) clearTimeout(silenceTimer);
        signal.removeEventListener("abort", onParentAbort);
      }
    }
    throw new Error("Model retry attempts exhausted.");
  }

  private async executeTool(
    call: ModelToolCall,
    run: StoredAgentRun,
    turn: number,
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    if (call.validationError) return { ok: false, error: call.validationError };
    const definition = this.resolveToolDefinition(call.toolName);
    if (!definition) {
      const allowed = this.tools.map((candidate) => candidate.name).join(", ");
      return {
        ok: false,
        error: `Tool is not allowlisted: ${call.toolName}. Allowlisted tools: ${allowed}.`,
      };
    }
    if (!isRecord(call.input))
      return { ok: false, error: "Tool arguments must be a JSON object." };
    let input: Record<string, unknown>;
    try {
      input = jsonClone(call.input, "tool arguments");
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
    if (isProjectFileTool(definition.name)) {
      const schemaError = validateToolInput(input, definition.inputSchema);
      if (schemaError) return { ok: false, error: schemaError };
      if (!run.projectPath) {
        return {
          ok: false,
          error:
            "Project file tool requires a trusted projectPath in the run scope.",
        };
      }
      try {
        signal.throwIfAborted();
        const result = await executeProjectFileTool(definition.name, input, {
          projectPath: run.projectPath,
          cwd: this.options.cwd,
        });
        return this.maybeSpillOutcome(definition.name, call.toolCallId, run, {
          ok: true,
          output: jsonClone(result, "tool output"),
        });
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    }
    if (isToolOutputTool(definition.name)) {
      const schemaError = validateToolInput(input, definition.inputSchema);
      if (schemaError) return { ok: false, error: schemaError };
      try {
        signal.throwIfAborted();
        const inspected = await executeToolOutputTool(definition.name, input, {
          toolOutputDir: this.toolOutputDir,
        });
        return { ok: true, output: jsonClone(inspected, "tool output") };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    }
    if (definition.name === DELEGATE_SPECIALIST_TOOL) {
      const schemaError = validateToolInput(input, definition.inputSchema);
      if (schemaError) return { ok: false, error: schemaError };
      const outcome = await this.executeSpecialistDelegation(
        call.toolCallId,
        input,
        run,
        turn,
        signal,
      );
      return this.maybeSpillOutcome(
        definition.name,
        call.toolCallId,
        run,
        outcome,
      );
    }
    const properties = isRecord(definition.inputSchema.properties)
      ? definition.inputSchema.properties
      : {};
    const projectScoped = "project_path" in properties;
    const projectRequired =
      Array.isArray(definition.inputSchema.required) &&
      definition.inputSchema.required.includes("project_path");
    const argument = input.project_path;
    if (
      projectScoped &&
      argument !== undefined &&
      argument !== null &&
      typeof argument !== "string"
    ) {
      return {
        ok: false,
        error: "arguments.project_path must be string or null.",
      };
    }
    const argumentProject = typeof argument === "string" ? argument : undefined;
    if (
      argumentProject &&
      (!run.projectPath ||
        !(await sameProjectPath(
          argumentProject,
          run.projectPath,
          this.options.cwd,
        )))
    ) {
      return {
        ok: false,
        error: run.projectPath
          ? `Tool project_path "${argumentProject}" is outside the run project scope (allowed: "${run.projectPath}"). Omit project_path to use the run project automatically.`
          : `Tool project_path "${argumentProject}" is outside the run project scope (no projectPath is bound to this run).`,
      };
    }
    if (projectScoped && projectRequired && !run.projectPath) {
      return {
        ok: false,
        error:
          "Engineering tool requires a trusted projectPath in the run scope.",
      };
    }
    // The host-owned run scope is authoritative; models may omit project_path.
    if (projectScoped && run.projectPath) input.project_path = run.projectPath;
    const schemaError = validateToolInput(input, definition.inputSchema);
    if (schemaError) return { ok: false, error: schemaError };
    const projectPath = run.projectPath ?? "";
    if (!projectPath && !definition.readOnly) {
      return {
        ok: false,
        error: "Engineering write requires a projectPath in the run scope.",
      };
    }

    let dispatched = false;
    let settlement:
      | Promise<
          | { status: "fulfilled"; value: unknown }
          | { status: "rejected"; error: unknown }
        >
      | undefined;
    try {
      signal.throwIfAborted();
      // Route specialist approvals to the parent Chief Engineer/bot thread so
      // interactive approval cards appear in the user's conversation.
      const approvalThreadId =
        typeof run.metadata?.parentThreadId === "string" &&
        run.metadata.parentThreadId.trim()
          ? run.metadata.parentThreadId
          : run.threadId;
      const engineeringMethod = methodForToolName(definition.name);
      if (!engineeringMethod) {
        return {
          ok: false,
          error: `Unknown engineering method for tool: ${definition.name}.`,
        };
      }
      const { rpcInput: strippedInput, viewArgs } = extractAgentViewArgs(
        engineeringMethod,
        input,
      );
      const rpcInput = expandSolverToolInput(definition.name, strippedInput);
      const optimizerArgs =
        engineeringMethod === "eng_update_node" &&
        typeof rpcInput.node_id === "string"
          ? { ...viewArgs, node_id: rpcInput.node_id }
          : viewArgs;
      const pending = this.executeEngineering({
        method: engineeringMethod,
        input: rpcInput,
        projectPath,
        readOnly: definition.readOnly,
        runId: run.runId,
        threadId: approvalThreadId,
        workspaceId: run.workspaceId,
        abortSignal: signal,
        onDispatch: () => {
          dispatched = true;
        },
      });
      // Always consume both outcomes, including when cancellation wins the outer race.
      settlement = pending.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error) => ({ status: "rejected" as const, error }),
      );
      const rawOutput = await abortable(pending, signal);
      signal.throwIfAborted();
      const optimized = optimizeEngineeringToolResponse(
        engineeringMethod,
        rawOutput,
        optimizerArgs,
      );
      return this.maybeSpillOutcome(definition.name, call.toolCallId, run, {
        ok: true,
        output: jsonClone(optimized, "tool output"),
      });
    } catch (error) {
      if (signal.aborted) {
        // Only the cooperative session RPC is awaited after dispatch. An arbitrary direct
        // executor may never settle, so its outcome remains explicitly indeterminate.
        if (dispatched && this.options.rpc && settlement) {
          const settled = await settlement;
          if (settled.status === "fulfilled") {
            try {
              const engineeringMethod = methodForToolName(definition.name);
              const optimized = engineeringMethod
                ? optimizeEngineeringToolResponse(
                    engineeringMethod,
                    settled.value,
                    extractAgentViewArgs(engineeringMethod, input).viewArgs,
                  )
                : settled.value;
              return this.maybeSpillOutcome(
                definition.name,
                call.toolCallId,
                run,
                {
                  ok: true,
                  output: jsonClone(optimized, "tool output"),
                },
              );
            } catch (outputError) {
              return { ok: false, error: errorMessage(outputError) };
            }
          }
        }
        return {
          ok: false,
          error: cancellationDetail(
            "Cancelled: " +
              errorMessage(signal.reason ?? error) +
              "; tool execution was aborted",
          ),
        };
      }
      // In particular, session approval denial is a failed tool result, never a
      // successful execution and never a raw-transport retry.
      return { ok: false, error: errorMessage(error) };
    }
  }

  private async maybeSpillOutcome(
    toolName: string,
    callId: string,
    run: StoredAgentRun,
    outcome: ToolOutcome,
  ): Promise<ToolOutcome> {
    if (!outcome.ok || outcome.output === undefined) return outcome;
    try {
      const spilled = await spillToolOutputIfLarge(outcome.output, {
        toolName,
        runId: run.runId,
        callId,
        toolOutputDir: this.toolOutputDir,
        maxInlineBytes: this.maxInlineToolOutputBytes,
      });
      if (!spilled.spilled) return outcome;
      return { ok: true, output: jsonClone(spilled.output, "tool output") };
    } catch {
      // Never lose a successful tool result if the spill directory is unwritable.
      return outcome;
    }
  }

  private async resolveDirectSpecialist(
    threadId: string | undefined,
  ): Promise<EngineeringSpecialist | undefined> {
    if (!threadId || this.specialists.size === 0) return undefined;
    const thread = await this.threads.get(threadId);
    const specialistId =
      typeof thread?.metadata?.specialist === "string"
        ? thread.metadata.specialist
        : undefined;
    if (!specialistId) return undefined;
    return this.specialists.get(specialistId);
  }

  private createSpecialistLoop(
    specialist: EngineeringSpecialist,
    hooks?: {
      onRunStarted?: AgentLoopOptions["onRunStarted"];
      onToolActivity?: AgentLoopOptions["onToolActivity"];
    },
  ): PersistentAgentLoop {
    const allowedMethods = this.options.allowMethods.filter((method) =>
      specialist.allowMethods.includes(method),
    );
    return new PersistentAgentLoop({
      threads: this.threads,
      backend: this.backend,
      resolveModel: this.resolveModel,
      allowMethods: allowedMethods,
      ...(specialist.allowSolvers?.length
        ? { allowSolvers: specialist.allowSolvers }
        : {}),
      ...(this.options.rpc ? { rpc: this.options.rpc } : {}),
      ...(this.options.toolExecutor
        ? { toolExecutor: this.options.toolExecutor }
        : {}),
      ...(this.options.cadMcpApprovalPolicy !== undefined
        ? { cadMcpApprovalPolicy: this.options.cadMcpApprovalPolicy }
        : {}),
      ...(this.options.memory ? { memory: this.options.memory } : {}),
      ...(this.options.approvals ? { approvals: this.options.approvals } : {}),
      ...(this.options.workspaces
        ? { workspaces: this.options.workspaces }
        : {}),
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      ...(hooks?.onRunStarted ? { onRunStarted: hooks.onRunStarted } : {}),
      ...(hooks?.onToolActivity
        ? { onToolActivity: hooks.onToolActivity }
        : {}),
      modelAdapter: this.adapter,
      compactor: this.compactor,
      instructions:
        "Specialist role: " +
        specialist.title +
        " (" +
        specialist.id +
        ")\n\n" +
        specialist.instructions +
        "\n\nReport concise, evidence-backed findings and artifact/run references back to the Chief Engineer or the user.",
      ...(this.options.memoryScope
        ? { memoryScope: this.options.memoryScope }
        : {}),
      ...(this.options.memoryLimit !== undefined
        ? { memoryLimit: this.options.memoryLimit }
        : {}),
      maxSteps: Math.min(this.maxSteps, specialist.maxSteps ?? this.maxSteps),
      maxContextBytes: this.maxContextBytes,
      toolOutputDir: this.toolOutputDir,
      maxInlineToolOutputBytes: this.maxInlineToolOutputBytes,
      ...(this.options.maxTokens !== undefined
        ? { maxTokens: this.options.maxTokens }
        : {}),
      ...(this.options.maxOutputTokens !== undefined
        ? { maxOutputTokens: this.options.maxOutputTokens }
        : {}),
      now: this.now,
      idGenerator: this.makeId,
      recoverOnStart: false,
    });
  }

  private async executeSpecialistDelegation(
    parentToolCallId: string,
    input: Record<string, unknown>,
    run: StoredAgentRun,
    turn: number,
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    const specialistId = String(input.specialist ?? "");
    const task = String(input.task ?? "");
    const resumeRunId =
      typeof input.resume_run_id === "string" && input.resume_run_id.trim()
        ? input.resume_run_id.trim()
        : undefined;
    const specialist = this.specialists.get(specialistId);
    if (!specialist) {
      return {
        ok: false,
        error:
          "Unknown specialist: " +
          specialistId +
          ". Available: " +
          [...this.specialists.keys()].join(", "),
      };
    }
    const allowedMethods = this.options.allowMethods.filter((method) =>
      specialist.allowMethods.includes(method),
    );
    if (allowedMethods.length === 0) {
      return {
        ok: false,
        error:
          "Specialist " +
          specialist.id +
          " has no permitted engineering methods in this run.",
      };
    }

    let resumed: StoredAgentRun | undefined;
    if (resumeRunId) {
      resumed = await this.findRun(resumeRunId);
      if (!resumed) {
        return {
          ok: false,
          error: "Saved specialist run not found: " + resumeRunId,
        };
      }
      if (
        resumed.workspaceId !== run.workspaceId ||
        resumed.projectPath !== run.projectPath
      ) {
        return {
          ok: false,
          error:
            "Cannot resume specialist run from a different workspace or project scope.",
        };
      }
      if (
        resumed.metadata?.specialist !== specialist.id ||
        resumed.metadata?.parentThreadId !== run.threadId
      ) {
        return {
          ok: false,
          error:
            "Saved specialist run " +
            resumeRunId +
            " does not belong to specialist " +
            specialist.id +
            " in this thread.",
        };
      }
    }

    let startedEmitted = false;
    const emitStarted = async (info?: { runId: string; threadId: string }) => {
      if (startedEmitted) return;
      startedEmitted = true;
      await this.emit(
        run,
        turn,
        "agent.specialist.started",
        "Delegated task to specialist " + specialist.id,
        {
          parentToolCallId,
          specialist: specialist.id,
          title: specialist.title,
          ...(info
            ? { childRunId: info.runId, childThreadId: info.threadId }
            : {}),
          ...(resumeRunId ? { resumeRunId } : {}),
        },
      ).catch(() => undefined);
    };

    const childLoop = this.createSpecialistLoop(specialist, {
      onRunStarted: async (info) => {
        await emitStarted(info);
      },
      onToolActivity: async (activity) => {
        await this.emit(
          run,
          turn,
          "agent.specialist.step",
          `${specialist.title}: ${activity.toolName} (${activity.status})`,
          {
            parentToolCallId,
            specialist: specialist.id,
            title: specialist.title,
            childRunId: activity.runId,
            childThreadId: activity.threadId,
            stepId: activity.toolCallId,
            toolName: activity.toolName,
            input: activity.input,
            status: activity.status,
            ...(activity.error ? { error: activity.error } : {}),
          },
        ).catch(() => undefined);
      },
    });

    if (resumed) {
      await emitStarted({ runId: resumed.runId, threadId: resumed.threadId });
    }

    let cancelPromise: Promise<void> | undefined;
    const cancelChild = (): Promise<void> => {
      cancelPromise ??= childLoop
        .cancelAllActive("Parent Chief Engineer run aborted")
        .catch(() => undefined);
      return cancelPromise;
    };
    const onAbort = () => {
      void cancelChild();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let finishedEmitted = false;
    try {
      signal.throwIfAborted();
      const childRun = resumed
        ? await abortable(
            childLoop.resume({
              threadId: resumed.threadId,
              runId: resumed.runId,
              prompt: task,
            }),
            signal,
          )
        : await abortable(
            childLoop.run({
              workspaceId: run.workspaceId,
              ...(run.projectPath ? { projectPath: run.projectPath } : {}),
              prompt: task,
              metadata: {
                specialist: specialist.id,
                parentRunId: run.runId,
                parentThreadId: run.threadId,
              },
            }),
            signal,
          );
      await this.emit(
        run,
        turn,
        "agent.specialist.finished",
        "Specialist " +
          specialist.id +
          " finished with status " +
          childRun.status,
        {
          parentToolCallId,
          specialist: specialist.id,
          childRunId: childRun.runId,
          childThreadId: childRun.threadId,
          status: childRun.status,
        },
      );
      finishedEmitted = true;
      const summary = {
        specialist: specialist.id,
        title: specialist.title,
        runId: childRun.runId,
        threadId: childRun.threadId,
        status: childRun.status,
        ...(childRun.output !== undefined ? { output: childRun.output } : {}),
        ...(childRun.error !== undefined ? { error: childRun.error } : {}),
      };
      if (childRun.status !== "completed") {
        const baseError =
          childRun.error ??
          `Specialist ${specialist.id} finished with status ${childRun.status}`;
        return {
          ok: false,
          output: summary,
          error: `Specialist "${specialist.id}" (runId: ${childRun.runId}, status: ${childRun.status}) did not complete: ${baseError}. Resume with ${DELEGATE_SPECIALIST_TOOL}({ specialist: ${JSON.stringify(specialist.id)}, resume_run_id: ${JSON.stringify(childRun.runId)}, task: "..." }).`,
        };
      }
      return { ok: true, output: summary };
    } catch (error) {
      if (signal.aborted) {
        await waitWithGrace(cancelChild(), SPECIALIST_CANCEL_GRACE_MS);
      }
      if (!finishedEmitted) {
        const status = signal.aborted ? "cancelled" : "failed";
        await this.emit(
          run,
          turn,
          "agent.specialist.finished",
          `Specialist ${specialist.id} finished with status ${status}`,
          {
            parentToolCallId,
            specialist: specialist.id,
            status,
            error: errorMessage(error),
          },
        ).catch(() => undefined);
      }
      return { ok: false, error: errorMessage(error) };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async persistCall(
    run: StoredAgentRun,
    turn: number,
    call: ModelToolCall,
    messages: ModelMessage[],
  ): Promise<void> {
    const input = safeToolCallInput(call.input);
    const assistant: ModelMessage = {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input,
        },
      ],
    };
    await this.appendModel(run, turn, assistant, {
      toolCall: {
        id: call.toolCallId,
        name: call.toolName,
        input,
        status: call.validationError ? "failed" : "running",
      },
    });
    messages.push(assistant);
    await this.notifyToolActivity(
      run,
      call,
      input,
      call.validationError ? "failed" : "running",
      call.validationError,
    );
  }

  private async persistCallBatch(
    run: StoredAgentRun,
    turn: number,
    calls: readonly ModelToolCall[],
    messages: ModelMessage[],
  ): Promise<void> {
    const prepared = calls.map((call) => ({
      call,
      input: safeToolCallInput(call.input),
    }));
    const assistant: ModelMessage = {
      role: "assistant",
      content: prepared.map(({ call, input }) => ({
        type: "tool-call" as const,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input,
      })),
    };
    const [first, ...rest] = prepared;
    if (!first) return;
    await this.appendModel(run, turn, assistant, {
      toolCall: {
        id: first.call.toolCallId,
        name: first.call.toolName,
        input: first.input,
        status: first.call.validationError ? "failed" : "running",
      },
    });
    for (const item of rest) {
      await this.threads.append({
        threadId: run.threadId,
        role: "assistant",
        content: `Tool call ${item.call.toolName} ${item.call.toolCallId}`,
        turn,
        toolCall: jsonClone(
          {
            id: item.call.toolCallId,
            name: item.call.toolName,
            input: item.input,
            status: item.call.validationError ? "failed" : "running",
          },
          "thread tool call",
        ),
        metadata: { [RUN_ID]: run.runId },
      });
    }
    messages.push(assistant);
    for (const { call, input } of prepared) {
      await this.notifyToolActivity(
        run,
        call,
        input,
        call.validationError ? "failed" : "running",
        call.validationError,
      );
    }
  }

  private async notifyToolActivity(
    run: StoredAgentRun,
    call: ModelToolCall,
    input: unknown,
    status: "running" | "completed" | "failed",
    error?: string,
  ): Promise<void> {
    if (!this.options.onToolActivity) return;
    try {
      await this.options.onToolActivity({
        runId: run.runId,
        threadId: run.threadId,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input,
        status,
        ...(error ? { error } : {}),
      });
    } catch {
      // Tool activity telemetry must never break execution.
    }
  }

  private async persistResult(
    run: StoredAgentRun,
    turn: number,
    call: ModelToolCall,
    outcome: ToolOutcome,
    messages: ModelMessage[],
  ): Promise<void> {
    const input = safeToolCallInput(call.input);
    const toolMessage = toolResultMessage(call, outcome);
    await this.appendModel(run, turn, toolMessage, {
      toolCall: {
        id: call.toolCallId,
        name: call.toolName,
        input,
        status: outcome.ok ? "completed" : "failed",
      },
      toolResult: {
        callId: call.toolCallId,
        ok: outcome.ok,
        ...(outcome.ok
          ? { output: jsonClone(outcome.output ?? null, "tool output") }
          : outcome.output !== undefined
            ? { output: jsonClone(outcome.output, "tool output") }
            : {}),
        ...(!outcome.ok ? { error: outcome.error ?? "Tool failed" } : {}),
        finishedAt: this.timestamp(),
      },
    });
    messages.push(toolMessage);
    await this.notifyToolActivity(
      run,
      call,
      input,
      outcome.ok ? "completed" : "failed",
      outcome.ok ? undefined : (outcome.error ?? "Tool failed"),
    );
  }

  private async appendModel(
    run: StoredAgentRun,
    turn: number,
    message: ModelMessage,
    extra: {
      toolCall?: ThreadMessage["toolCall"];
      toolResult?: ThreadMessage["toolResult"];
    } = {},
  ): Promise<ThreadMessage> {
    const content = messageContent(message);
    return this.threads.append({
      threadId: run.threadId,
      role: message.role as ThreadRole,
      content,
      turn,
      ...(extra.toolCall
        ? { toolCall: jsonClone(extra.toolCall, "thread tool call") }
        : {}),
      ...(extra.toolResult
        ? { toolResult: jsonClone(extra.toolResult, "thread tool result") }
        : {}),
      metadata: {
        [RUN_ID]: run.runId,
        [MODEL_MESSAGE]: jsonClone(message, "model message"),
      },
    });
  }

  private async emit(
    run: StoredAgentRun,
    turn: number,
    type: string,
    content: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const payload = { runId: run.runId, ...jsonClone(data, "run event data") };
    if (this.threads.appendEvent) {
      await this.threads.appendEvent({
        threadId: run.threadId,
        type,
        role: "system",
        content,
        turn,
        data: payload,
        metadata: { [RUN_ID]: run.runId },
      });
    } else {
      await this.threads.append({
        threadId: run.threadId,
        role: "system",
        content: "[" + type + "] " + content,
        turn,
        metadata: { [RUN_ID]: run.runId, agentEvent: type, data: payload },
      });
    }
  }

  private async buildInstructions(
    run: StoredAgentRun,
    signal: AbortSignal,
    turn: number,
  ): Promise<string> {
    signal.throwIfAborted();
    const defaultInstructions = this.options.chiefEngineer
      ? buildChiefEngineerInstructions([...this.specialists.values()])
      : DEFAULT_INSTRUCTIONS;
    const base =
      typeof this.options.instructions === "function"
        ? await this.options.instructions(publicRun(run))
        : (this.options.instructions ?? defaultInstructions);
    if (typeof base !== "string")
      throw new TypeError("instructions must resolve to a string.");
    const sections = [base];
    if (run.projectPath) {
      sections.push(
        "Trusted host run scope:\n" +
          "Canonical project path (project_path): " +
          JSON.stringify(run.projectPath) +
          "\n" +
          "Workspace ID: " +
          JSON.stringify(run.workspaceId) +
          "\n" +
          "For project-scoped tools, use the exact canonical project path above as project_path. " +
          "Do not guess or substitute another path. The host validates every tool path against this scope.",
      );
    }
    sections.push(
      "Large tool outputs:\n" +
        "When a tool response is large, the host saves it to a file and returns a compact notice with file_path, byte/line counts, and a top-level JSON structure summary. " +
        "Do not re-run the tool. Inspect ONLY spilled tool output files (never project files) with " +
        TOOL_OUTPUT_READ_LINES_TOOL +
        " (1-based line ranges), " +
        TOOL_OUTPUT_JSON_STRUCTURE_TOOL +
        " (nested JSON structure), and " +
        TOOL_OUTPUT_JSON_GET_TOOL +
        " (specific JSON elements by path, slice, or wildcard).",
    );
    if (this.options.memory) {
      const scope = await this.memoryScope(run);
      const projectPath = run.projectPath ?? run.workspaceId;
      const recalled = await this.options.memory.recall(
        memoryQueryFromPrompt(run.prompt),
        projectPath,
        {
          scopes: [scope],
          limit: this.options.memoryLimit ?? 8,
          includeStale: false,
        },
      );
      signal.throwIfAborted();
      const texts = recalled
        .map((entry) => {
          if (!entry || typeof entry.text !== "string")
            throw new TypeError("MemoryPort returned an invalid entry.");
          return entry.text;
        })
        .filter(Boolean);
      if (texts.length > 0) {
        sections.push(
          "Relevant long-term memory for this project/workspace only:\n" +
            texts.map((text) => "- " + text).join("\n"),
        );
      }
      await this.emit(
        run,
        turn,
        "agent.memory.recalled",
        "Long-term memory recalled",
        {
          count: texts.length,
          scope: jsonClone(scope, "memory scope"),
        },
      );
    }
    if (this.options.observationalMemory?.beforeRun) {
      const observed = await this.options.observationalMemory.beforeRun({
        run: publicRun(run),
        prompt: run.prompt,
        abortSignal: signal,
      });
      if (observed !== undefined && typeof observed !== "string") {
        throw new TypeError(
          "Observational memory beforeRun must return a string or undefined.",
        );
      }
      if (observed) sections.push(observed);
    }
    return sections.join("\n\n");
  }

  private async memoryScope(run: StoredAgentRun): Promise<MemoryScope> {
    if (this.options.memoryScope)
      return this.options.memoryScope(publicRun(run));
    return {
      kind: "project",
      projectId: run.projectPath
        ? this.options.cwd
          ? path.resolve(this.options.cwd, run.projectPath)
          : path.resolve(run.projectPath)
        : "workspace:" + run.workspaceId,
    };
  }

  private async loadModelHistory(run: StoredAgentRun): Promise<ModelMessage[]> {
    const records = await this.readRecords(run.threadId);
    const fromSeq = run.resumeFromSeq;
    if (
      fromSeq !== undefined &&
      fromSeq > 0 &&
      !records.some((record) => record.seq === fromSeq)
    ) {
      throw new RangeError(
        "resume fromSeq does not name a persisted thread record: " + fromSeq,
      );
    }
    let selected =
      fromSeq === undefined
        ? records
        : records.filter((record) => record.seq >= fromSeq);
    selected = expandToolBoundary(selected, records);
    const entries = selected.flatMap((record) => {
      const message = modelMessageOf(record, records);
      return message ? [{ message, seq: record.seq }] : [];
    });
    const ordered = orderToolResults(entries);
    const messages = ordered.map((entry) => entry.message);
    assertToolPairing(closeUnansweredToolCalls(messages, "interrupted"));
    return closeUnansweredToolCalls(messages, "interrupted");
  }

  private async closePersistedUnanswered(
    threadId: string,
    runId: string | undefined,
    reason: "interrupted" | "cancelled" | "failed",
    turn: number,
    detail: string,
  ): Promise<void> {
    const records = await this.readRecords(threadId);
    const answered = new Set<string>();
    for (const record of records) {
      if (record.role === "tool" && record.toolResult)
        answered.add(record.toolResult.callId);
    }
    const calls = records.filter(
      (record) =>
        record.role === "assistant" &&
        record.toolCall &&
        (runId === undefined || record.metadata?.[RUN_ID] === runId) &&
        !answered.has(record.toolCall.id),
    );
    for (const record of calls) {
      const call = record.toolCall!;
      // Re-read answered ids so repeated recovery/cancel is idempotent.
      const latest = await this.readRecords(threadId);
      if (
        latest.some(
          (candidate) =>
            candidate.role === "tool" &&
            candidate.toolResult?.callId === call.id,
        )
      )
        continue;
      const error =
        detail +
        ": tool call " +
        call.id +
        " (" +
        call.name +
        ") has no result; whether it took effect is unknown.";
      const outcome: ToolOutcome = { ok: false, error };
      const fakeRun: StoredAgentRun = {
        version: 1,
        id: runId ?? String(record.metadata?.[RUN_ID] ?? "recovery"),
        runId: runId ?? String(record.metadata?.[RUN_ID] ?? "recovery"),
        threadId,
        workspaceId: "",
        prompt: "",
        status: "running",
        createdAt: record.createdAt,
        updatedAt: record.createdAt,
        rev: 1,
      };
      const message = toolResultMessage(
        {
          toolCallId: call.id,
          toolName: call.name,
          input: call.input,
        },
        outcome,
      );
      await this.appendModel(fakeRun, turn, message, {
        toolCall: { ...call, status: "failed" },
        toolResult: {
          callId: call.id,
          ok: false,
          error,
          finishedAt: this.timestamp(),
        },
      });
    }
  }

  private async readRecords(threadId: string): Promise<ThreadRecord[]> {
    const resumed = await this.threads.resume({ threadId });
    if (!resumed.resumed)
      throw new Error("Thread history could not be resumed: " + threadId);
    return [...resumed.messages, ...resumed.events].sort(
      (a, b) => a.seq - b.seq,
    );
  }

  private async loadRuns(): Promise<StoredAgentRun[]> {
    const runs = await this.backend.load<StoredAgentRun>(AGENT_RUN_COLLECTION);
    for (const run of runs) validateStoredRun(run);
    return runs;
  }

  private async findRun(runId: string): Promise<StoredAgentRun | undefined> {
    return (await this.loadRuns()).find((run) => run.runId === runId);
  }

  private async requiredRun(runId: string): Promise<StoredAgentRun> {
    const run = await this.findRun(runId);
    if (!run) throw new Error("Agent run not found: " + runId);
    return run;
  }

  private async latestRun(
    threadId: string,
  ): Promise<StoredAgentRun | undefined> {
    return (await this.loadRuns())
      .filter((run) => run.threadId === threadId)
      .sort(
        (a, b) => b.createdAt - a.createdAt || b.runId.localeCompare(a.runId),
      )[0];
  }

  private async transition(
    runId: string,
    status: AgentRunStatus,
    patch: { output?: string; error?: string } = {},
  ): Promise<StoredAgentRun> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = await this.requiredRun(runId);
      if (current.status === status && Object.keys(patch).length === 0)
        return current;
      if (TERMINAL.has(current.status)) return current;
      const allowed =
        current.status === "pending"
          ? ["running", "failed", "cancelled", "interrupted"]
          : current.status === "running"
            ? ["completed", "failed", "cancelled", "interrupted"]
            : [];
      if (!allowed.includes(status))
        throw new Error(
          "Invalid agent run transition " + current.status + " -> " + status,
        );
      const timestamp = this.timestamp(current.updatedAt);
      const next: StoredAgentRun = {
        ...structuredClone(current),
        status,
        updatedAt: timestamp,
        ...(TERMINAL.has(status) ? { finishedAt: timestamp } : {}),
        ...(patch.output !== undefined ? { output: patch.output } : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
        rev: current.rev + 1,
      };
      try {
        await this.backend.write({
          [AGENT_RUN_COLLECTION]: {
            put: [next],
            expectedRev: { [runId]: current.rev },
          },
        });
        this.onEvent?.({ type: "agent.run", run: publicRun(next) });
        return next;
      } catch (error) {
        if (!isConflict(error) || attempt === 7) throw error;
      }
    }
    throw new Error("Agent run update retry exhausted.");
  }

  private async finalize(
    runId: string,
    status: AgentRunStatus,
    patch: { output?: string; error?: string },
  ): Promise<AgentRunRecord> {
    const before = await this.requiredRun(runId);
    const after = await this.transition(runId, status, patch);
    // A late model/tool result must not emit a winning event over another terminal result.
    if (after.status !== status) return publicRun(after);
    if (after.rev !== before.rev) {
      const records = await this.readRecords(after.threadId);
      const turn = records.at(-1)?.turn ?? 1;
      await this.emit(
        after,
        turn,
        "agent.run." + status,
        "Agent run " + status,
        {
          status,
          ...(patch.output !== undefined ? { output: patch.output } : {}),
          ...(patch.error !== undefined ? { error: patch.error } : {}),
        },
      );
      if (this.options.observationalMemory?.afterRun) {
        try {
          await this.options.observationalMemory.afterRun({
            run: publicRun(after),
            abortSignal:
              this.activeRuns.get(runId)?.controller.signal ??
              new AbortController().signal,
          });
        } catch (error) {
          // Observability cannot rewrite an already-terminal engineering run.
          try {
            await this.emit(
              after,
              turn,
              "agent.observational-memory.error",
              "Observational memory failed",
              {
                error: errorMessage(error),
              },
            );
          } catch {
            /* terminal run result remains durable */
          }
        }
      }
    }
    return publicRun(after);
  }

  private resolveToolDefinition(
    toolName: string,
  ): AgentToolDefinition | undefined {
    const exact = this.tools.find((candidate) => candidate.name === toolName);
    if (exact) return exact;
    if (isSpecialistDelegateTool(toolName)) {
      return this.tools.find(
        (candidate) => candidate.name === DELEGATE_SPECIALIST_TOOL,
      );
    }
    const resolvedOutput = resolveToolOutputToolName(toolName);
    if (resolvedOutput) {
      return this.tools.find((candidate) => candidate.name === resolvedOutput);
    }
    const legacyMethod = methodForToolName(toolName);
    if (legacyMethod) {
      const canonical = toolNameForMethod(legacyMethod);
      return this.tools.find((candidate) => candidate.name === canonical);
    }
    return undefined;
  }

  private timestamp(minimum = 0): number {
    const value = this.now();
    if (!Number.isFinite(value) || value < 0)
      throw new Error("Agent clock returned an invalid timestamp.");
    return Math.max(Math.floor(value), Math.floor(minimum));
  }
}

function delegateSpecialistToolDefinition(
  specialists: readonly EngineeringSpecialist[],
): AgentToolDefinition {
  const ids = specialists.map((specialist) => specialist.id);
  const summary = specialists
    .map((specialist) => specialist.id + " (" + specialist.title + ")")
    .join(", ");
  return {
    name: DELEGATE_SPECIALIST_TOOL,
    description:
      "Delegate a focused engineering task to a project-scoped specialist subagent (" +
      summary +
      "). Inherits this run's exact workspaceId and projectPath and returns a resumable runId.",
    inputSchema: {
      type: "object",
      properties: {
        specialist: {
          type: "string",
          enum: ids,
          minLength: 1,
          description: "Target specialist role ID.",
        },
        task: {
          type: "string",
          minLength: 1,
          description:
            "Complete brief: exact node IDs, frozen budgets/coordinates, target requirements, and expected evidence.",
        },
        resume_run_id: {
          type: ["string", "null"],
          minLength: 1,
          description:
            "Optional prior specialist runId to continue an existing specialist thread instead of starting over.",
        },
      },
      required: ["specialist", "task"],
      additionalProperties: false,
    },
    readOnly: false,
  };
}

export const DEFAULT_INSTRUCTIONS =
  "You are an engineering assistant. Use only the explicitly provided engineering tools. " +
  "Do not claim a write or verification succeeded when its tool result failed. " +
  "No implicit filesystem, shell, or UI mutation tools are available.";

function validateRunInput(input: AgentRunInput): void {
  if (!input || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new TypeError("Agent run prompt must be a non-empty string.");
  }
  if (
    input.threadId !== undefined &&
    (typeof input.threadId !== "string" || !input.threadId)
  ) {
    throw new TypeError("threadId must be a non-empty string.");
  }
  if (
    input.workspaceId !== undefined &&
    (typeof input.workspaceId !== "string" || !input.workspaceId)
  ) {
    throw new TypeError("workspaceId must be a non-empty string.");
  }
  if (
    input.projectPath !== undefined &&
    (typeof input.projectPath !== "string" || !input.projectPath)
  ) {
    throw new TypeError("projectPath must be a non-empty string.");
  }
  if (
    input.resumeFromSeq !== undefined &&
    (!Number.isInteger(input.resumeFromSeq) || input.resumeFromSeq < 0)
  ) {
    throw new RangeError("resumeFromSeq must be a non-negative integer.");
  }
}

function validateResumeInput(input: AgentResumeInput): void {
  if (!input || typeof input.threadId !== "string" || !input.threadId) {
    throw new TypeError("resume requires a threadId.");
  }
  if (
    input.runId !== undefined &&
    (typeof input.runId !== "string" || !input.runId)
  ) {
    throw new TypeError("runId must be a non-empty string.");
  }
  if (
    input.prompt !== undefined &&
    (typeof input.prompt !== "string" || !input.prompt.trim())
  ) {
    throw new TypeError(
      "resume prompt must be a non-empty string when supplied.",
    );
  }
  if (
    input.fromSeq !== undefined &&
    (!Number.isInteger(input.fromSeq) || input.fromSeq < 0)
  ) {
    throw new RangeError("fromSeq must be a non-negative integer.");
  }
}

function validateLanguageModel(model: unknown): void {
  if (typeof model === "string" && model) return;
  if (
    !isRecord(model) ||
    typeof model.modelId !== "string" ||
    typeof model.specificationVersion !== "string" ||
    (typeof model.doGenerate !== "function" &&
      typeof model.doStream !== "function")
  ) {
    throw new TypeError("Model resolver must return an AI SDK LanguageModel.");
  }
}

function validateStoredRun(run: StoredAgentRun): void {
  if (
    !run ||
    run.version !== HOST_PROTOCOL_VERSION ||
    run.id !== run.runId ||
    typeof run.runId !== "string" ||
    !run.runId ||
    typeof run.threadId !== "string" ||
    !run.threadId ||
    !Number.isInteger(run.rev) ||
    run.rev < 1 ||
    ![
      "pending",
      "running",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
    ].includes(run.status) ||
    typeof run.createdAt !== "number" ||
    typeof run.updatedAt !== "number"
  ) {
    throw new Error("Invalid persisted agent run record.");
  }
}

function publicRun(stored: StoredAgentRun): AgentRunRecord {
  const { rev: _rev, ...run } = stored;
  void _rev;
  return structuredClone(run);
}

async function sameProjectPath(
  candidate: string,
  scoped: string,
  cwd?: string,
): Promise<boolean> {
  const left = cwd ? path.resolve(cwd, candidate) : path.resolve(candidate);
  const right = cwd ? path.resolve(cwd, scoped) : path.resolve(scoped);
  if (left === right) return true;
  try {
    return (await realpath(left)) === (await realpath(right));
  } catch {
    return false;
  }
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1)
    throw new RangeError(label + " must be a positive integer.");
  return value;
}

function isConflict(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error.name === "RevConflict" || error.name === "StaleWriterError")
  );
}

function lastUserText(records: readonly ThreadRecord[]): string | undefined {
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]!;
    if (record.role === "user" && !("type" in record)) return record.content;
  }
  return undefined;
}

function messageContent(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "tool-call")
        return "Tool call " + part.toolName + " " + part.toolCallId;
      if (part.type === "tool-result") {
        return part.output.type === "text" || part.output.type === "error-text"
          ? part.output.value
          : JSON.stringify(part.output);
      }
      return "[" + part.type + "]";
    })
    .join("\n");
}

const SPECIALIST_CANCEL_GRACE_MS = 2_000;

function safeToolCallInput(value: unknown): unknown {
  try {
    return jsonClone(value ?? null, "tool call input");
  } catch (error) {
    return {
      __unserializable: true,
      error: errorMessage(error),
    };
  }
}

async function waitWithGrace(
  promise: Promise<void>,
  graceMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function toolResultMessage(
  call: ModelToolCall,
  outcome: ToolOutcome,
): ModelMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: outcome.ok
          ? {
              type: "json",
              value: jsonClone(
                outcome.output ?? null,
                "tool output",
              ) as JSONValue,
            }
          : { type: "error-text", value: outcome.error ?? "Tool failed" },
      },
    ],
  };
}

function modelMessageOf(
  record: ThreadRecord,
  records: readonly ThreadRecord[],
): ModelMessage | undefined {
  if ("type" in record) return undefined;
  const raw = record.metadata?.[MODEL_MESSAGE];
  if (raw !== undefined) {
    if (
      !isRecord(raw) ||
      !["system", "user", "assistant", "tool"].includes(String(raw.role)) ||
      (typeof raw.content !== "string" && !Array.isArray(raw.content))
    ) {
      throw new Error(
        "Invalid persisted model message at seq " + record.seq + ".",
      );
    }
    return structuredClone(raw) as ModelMessage;
  }
  if (record.role === "system") return undefined;
  if (record.role === "user") return { role: "user", content: record.content };
  if (record.role === "assistant" && record.toolCall) {
    return {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: record.toolCall.id,
          toolName: record.toolCall.name,
          input: record.toolCall.input ?? null,
        },
      ],
    };
  }
  if (record.role === "assistant")
    return { role: "assistant", content: record.content };
  if (record.role === "tool" && record.toolResult) {
    const call = records.find(
      (candidate) =>
        candidate.role === "assistant" &&
        candidate.toolCall?.id === record.toolResult!.callId,
    )?.toolCall;
    const outcome: ToolOutcome = record.toolResult.ok
      ? { ok: true, output: record.toolResult.output }
      : { ok: false, error: record.toolResult.error ?? "Tool failed" };
    return toolResultMessage(
      {
        toolCallId: record.toolResult.callId,
        toolName: call?.name ?? record.toolCall?.name ?? "engineering_tool",
        input: call?.input ?? null,
      },
      outcome,
    );
  }
  return undefined;
}

/** Include the other half of a pair when fromSeq starts inside a tool exchange. */
function expandToolBoundary(
  selected: ThreadRecord[],
  all: readonly ThreadRecord[],
): ThreadRecord[] {
  const chosen = new Set(selected.map((record) => record.seq));
  const calls = new Map<string, ThreadRecord>();
  const results = new Map<string, ThreadRecord>();
  for (const record of all) {
    if (record.role === "assistant" && record.toolCall)
      calls.set(record.toolCall.id, record);
    if (record.role === "tool" && record.toolResult)
      results.set(record.toolResult.callId, record);
  }
  for (const record of selected) {
    const callId =
      record.role === "assistant"
        ? record.toolCall?.id
        : record.role === "tool"
          ? record.toolResult?.callId
          : undefined;
    if (!callId) continue;
    const call = calls.get(callId);
    const result = results.get(callId);
    if (call && !chosen.has(call.seq)) {
      chosen.add(call.seq);
    }
    if (result && !chosen.has(result.seq)) {
      chosen.add(result.seq);
    }
  }
  return all.filter((record) => chosen.has(record.seq));
}

/** Move persisted late recovery results next to their calls for provider-valid history. */
function orderToolResults(
  entries: Array<{ message: ModelMessage; seq: number }>,
): Array<{ message: ModelMessage; seq: number }> {
  const resultByCall = new Map<string, number>();
  entries.forEach((entry, index) => {
    if (entry.message.role !== "tool" || !Array.isArray(entry.message.content))
      return;
    for (const part of entry.message.content) {
      if (part.type === "tool-result") resultByCall.set(part.toolCallId, index);
    }
  });
  const consumed = new Set<number>();
  const ordered: Array<{ message: ModelMessage; seq: number }> = [];
  entries.forEach((entry, index) => {
    if (consumed.has(index)) return;
    ordered.push(entry);
    if (
      entry.message.role !== "assistant" ||
      !Array.isArray(entry.message.content)
    )
      return;
    for (const part of entry.message.content) {
      if (part.type !== "tool-call") continue;
      const resultIndex = resultByCall.get(part.toolCallId);
      if (resultIndex !== undefined && resultIndex > index) {
        ordered.push(entries[resultIndex]!);
        consumed.add(resultIndex);
      }
    }
  });
  return ordered;
}
