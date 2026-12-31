import { randomUUID } from "node:crypto";
import type {
  ApprovalAction,
  ApprovalAuthorizationResult,
  ApprovalAuthorizeDetailedOptions,
  DetailedApprovalPort,
} from "@engbench/core";
import {
  HOST_PROTOCOL_VERSION,
  type ApprovalDecision,
  type ApprovalRequest,
  type ApprovalStatus,
  type HumanApproval,
} from "@engbench/protocol";
import {
  FileDataBackend,
  RevConflict,
  type Batch,
  type DataBackend,
} from "../storage/backend";
import {
  canonicalApprovalInput,
  cleanApprovalActor,
  cleanApprovalBoolean,
  cleanApprovalExpectedRev,
  cleanApprovalExpiry,
  cleanApprovalId,
  cleanApprovalInput,
  cleanApprovalLimit,
  cleanApprovalMethod,
  cleanApprovalProjectPath,
  cleanApprovalReason,
  cleanApprovalScopeId,
  cleanApprovalStatus,
  cleanApprovalTimeout,
  cleanApprovalTimestamp,
} from "./validation";

export const APPROVAL_COLLECTIONS = {
  requests: "approvals.requests",
  decisions: "approvals.decisions",
} as const;

/** Adapter revisions are returned so HostRpc clients can supply expectedRev. */
export type ApprovalRequestRecord = ApprovalRequest & {
  rev: number;
  /** Adapter extension; absent protocol fields are conservatively treated as writes. */
  readOnly: boolean;
};

export type ApprovalDecisionRecord = ApprovalDecision & {
  id: string;
  rev: number;
};

export interface CreateApprovalRequestInput {
  method: string;
  input: Record<string, unknown>;
  projectPath: string;
  workspaceId?: string;
  threadId?: string;
  runId?: string;
  reason?: string;
  expiresAt?: number;
  readOnly?: boolean;
}

export interface DecideApprovalInput {
  requestId: string;
  approved: boolean;
  actor?: string;
  reason?: string;
  revisedInput?: Record<string, unknown>;
  /** Optimistic revision of the pending request. */
  expectedRev?: number;
}

export interface ApprovalListInput {
  status?: ApprovalStatus;
  method?: string;
  projectPath?: string;
  workspaceId?: string;
  threadId?: string;
  runId?: string;
  limit?: number;
}

export interface ApprovalHandlerDecision {
  /** When supplied, it must match the request passed to the handler. */
  requestId?: string;
  approved: boolean;
  actor?: string;
  reason?: string;
  revisedInput?: Record<string, unknown>;
}

export type ApprovalHandler = (
  request: ApprovalRequestRecord,
  signal: AbortSignal,
) => ApprovalHandlerDecision | void | Promise<ApprovalHandlerDecision | void>;

export interface AuthorizeApprovalOptions {
  signal?: AbortSignal;
  /** Overrides the configured timeout for this authorization attempt. */
  timeoutMs?: number;
}

export interface PersistentApprovalPortOptions {
  dataDir?: string;
  backend?: DataBackend;
  filename?: string;
  handler?: ApprovalHandler;
  now?: () => number;
  idGenerator?: () => string;
  /** Default wait and interactive request lifetime. Defaults to 30 seconds. */
  timeoutMs?: number;
  /** Lifetime of requests created through the router API. Defaults to five minutes. */
  defaultTtlMs?: number;
  /** Explicitly allow read-only actions without a card. Defaults to false. */
  allowReadOnly?: boolean;
  /** Defaults to true for an owned backend and false for an injected backend. */
  closeBackend?: boolean;
}

interface NormalizedAction extends CreateApprovalRequestInput {
  readOnly: boolean;
}

interface Waiter {
  resolve: (decision: ApprovalDecisionRecord) => void;
  reject: (error: Error) => void;
}

type PromptOutcome =
  | { kind: "decision"; decision: ApprovalDecisionRecord }
  | { kind: "handler"; value: ApprovalHandlerDecision | void }
  | { kind: "handlerError"; error: unknown }
  | { kind: "initial" }
  | { kind: "timeout" }
  | { kind: "abort"; error: Error };

export class ApprovalConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ApprovalConflictError";
  }
}

export class ApprovalNotFoundError extends Error {
  constructor(requestId: string) {
    super("Approval request not found: " + requestId);
    this.name = "ApprovalNotFoundError";
  }
}

export class ApprovalTimeoutError extends Error {
  constructor(requestId: string) {
    super("Approval request timed out: " + requestId);
    this.name = "ApprovalTimeoutError";
  }
}

export class ApprovalAbortedError extends Error {
  constructor(requestId: string, options?: ErrorOptions) {
    super("Approval request was aborted: " + requestId, options);
    this.name = "ApprovalAbortedError";
  }
}

export class ApprovalClosedError extends Error {
  constructor() {
    super("Approval port is closed.");
    this.name = "ApprovalClosedError";
  }
}

/**
 * Persistent, explicit approvals with atomic request revision checks.
 *
 * - Router callers use request(createInput), list/listPending, get, getDecision, and decide.
 * - The ApprovalPort-compatible request(fullRequest) form persists and waits for a decision.
 * - authorize requires a handler and reuses only the latest exact, unexpired approval;
 *   otherwise it asks that handler. No handler always means false (except opt-in read-only).
 * - revisedInput is returned as evidence only. It never replaces request.input and never
 *   authorizes the original boolean authorize(action) call when it differs.
 * - Waiter wakeup is process-local; other runtimes observe the persisted decision on their next call.
 */
export class PersistentApprovalPort implements DetailedApprovalPort {
  readonly backend: DataBackend;
  private readonly handler: ApprovalHandler | undefined;
  private readonly clock: () => number;
  private readonly makeId: () => string;
  private readonly timeoutMs: number;
  private readonly defaultTtlMs: number;
  private readonly allowReadOnly: boolean;
  private readonly closeBackend: boolean;
  private readonly waiters = new Map<string, Set<Waiter>>();
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(dataDir: string, options?: PersistentApprovalPortOptions);
  constructor(options: PersistentApprovalPortOptions);
  constructor(
    dataDirOrOptions: string | PersistentApprovalPortOptions,
    additional: PersistentApprovalPortOptions = {},
  ) {
    const options =
      typeof dataDirOrOptions === "string"
        ? { ...additional, dataDir: dataDirOrOptions }
        : dataDirOrOptions;
    if (!options.backend && !options.dataDir) {
      throw new TypeError(
        "PersistentApprovalPort requires a dataDir or DataBackend.",
      );
    }
    if (
      options.handler !== undefined &&
      typeof options.handler !== "function"
    ) {
      throw new TypeError("Approval handler must be a function.");
    }
    this.backend =
      options.backend ??
      new FileDataBackend(options.dataDir!, {
        filename: options.filename ?? "approvals.json",
      });
    this.handler = options.handler;
    this.clock = options.now ?? Date.now;
    this.makeId = options.idGenerator ?? randomUUID;
    this.timeoutMs = cleanApprovalTimeout(options.timeoutMs ?? 30_000);
    this.defaultTtlMs = cleanApprovalTimeout(
      options.defaultTtlMs ?? 300_000,
      "Approval default TTL",
    );
    this.allowReadOnly = options.allowReadOnly ?? false;
    if (typeof this.allowReadOnly !== "boolean")
      throw new TypeError("allowReadOnly must be boolean.");
    this.closeBackend = options.closeBackend ?? !options.backend;
  }

  /** True only for an exact explicit approval or an explicitly enabled read-only bypass. */
  async authorize(
    action: ApprovalAction,
    options: AuthorizeApprovalOptions = {},
  ): Promise<boolean> {
    return (await this.authorizeAction(action, options)).allowed;
  }

  /** Structured authorization outcome with failure reason codes and optional human approval. */
  async authorizeDetailed(
    action: ApprovalAction,
    options: AuthorizeApprovalOptions & ApprovalAuthorizeDetailedOptions = {},
  ): Promise<ApprovalAuthorizationResult> {
    const result = await this.authorizeAction(action, options);
    if (!result.allowed) {
      return {
        allowed: false,
        code: result.code,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.revisedInput !== undefined
          ? { revisedInput: result.revisedInput }
          : {}),
      };
    }
    if (options.requireHuman) {
      const humanApproval = result.decision
        ? extractHumanApproval(result.decision)
        : undefined;
      if (!humanApproval) {
        return {
          allowed: false,
          code: "missing_human_metadata",
          reason:
            "Human approval decision must include both approver (actor) and reason.",
        };
      }
      return { allowed: true, humanApproval };
    }
    return { allowed: true };
  }

  /** Return human identity only from the same exact, persisted decision used by authorize. */
  async authorizeHuman(
    action: ApprovalAction,
    options: AuthorizeApprovalOptions = {},
  ): Promise<HumanApproval | undefined> {
    const result = await this.authorizeDetailed(action, {
      ...options,
      requireHuman: true,
    });
    return result.allowed ? result.humanApproval : undefined;
  }

  private async authorizeAction(
    action: ApprovalAction,
    options: AuthorizeApprovalOptions,
  ): Promise<
    | { allowed: true; decision?: ApprovalDecisionRecord }
    | {
        allowed: false;
        code: Extract<ApprovalAuthorizationResult, { allowed: false }>["code"];
        reason?: string;
        revisedInput?: Record<string, unknown>;
      }
  > {
    if (this.closed || this.closing) {
      return {
        allowed: false,
        code: "port_closed",
        reason: "Approval port is closed.",
      };
    }
    let normalized: NormalizedAction;
    let timeoutMs: number;
    try {
      normalized = normalizeAction(action);
      timeoutMs =
        options.timeoutMs === undefined
          ? this.timeoutMs
          : cleanApprovalTimeout(options.timeoutMs);
    } catch (error) {
      return {
        allowed: false,
        code: "invalid_input",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    try {
      if (normalized.readOnly && this.allowReadOnly) return { allowed: true };
      if (!this.handler) {
        return {
          allowed: false,
          code: "no_handler",
          reason: "No approval handler is configured.",
        };
      }
      const persisted = await this.findPersistedApproval(normalized);
      if (persisted) return { allowed: true, decision: persisted };
      // Decouple request/decision lifetime from the interactive wait timeout.
      const request = await this.run(() =>
        this.createRequest({
          ...normalized,
          expiresAt: this.timestamp() + this.defaultTtlMs,
        }),
      );
      const decision = await this.promptForDecision(request, {
        signal: options.signal,
        timeoutMs,
      });
      const allowed = await this.decisionAllows(
        request.id,
        decision,
        normalized,
      );
      if (allowed) return { allowed: true, decision };
      return {
        allowed: false,
        code: "denied",
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        ...(decision.revisedInput !== undefined
          ? { revisedInput: decision.revisedInput }
          : {}),
      };
    } catch (error) {
      if (error instanceof ApprovalTimeoutError) {
        return {
          allowed: false,
          code: "timeout",
          reason: error.message,
        };
      }
      if (error instanceof ApprovalClosedError) {
        return {
          allowed: false,
          code: "port_closed",
          reason: error.message,
        };
      }
      if (error instanceof ApprovalAbortedError) {
        return {
          allowed: false,
          code: "denied",
          reason: error.message,
        };
      }
      // Authorization fails closed; diagnostics remain in persisted records.
      return {
        allowed: false,
        code: "handler_error",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** ApprovalPort-compatible form: persist a full pending request and wait for its decision. */
  request(request: ApprovalRequest): Promise<ApprovalDecisionRecord>;
  /** HostRpc router form: create and return a pending request without waiting. */
  request(input: CreateApprovalRequestInput): Promise<ApprovalRequestRecord>;
  async request(
    input: ApprovalRequest | CreateApprovalRequestInput,
  ): Promise<ApprovalRequestRecord | ApprovalDecisionRecord> {
    if (isFullApprovalRequest(input)) {
      const request = await this.run(() => this.createFullRequest(input));
      return this.promptForDecision(request, { timeoutMs: this.timeoutMs });
    }
    return this.run(() => this.createRequest(input));
  }

  /** ApprovalPort-compatible signature; the adapter also has a result-returning router overload. */
  decide(decision: ApprovalDecision): Promise<void>;
  decide(input: DecideApprovalInput): Promise<ApprovalDecisionRecord>;
  decide(
    input: ApprovalDecision | DecideApprovalInput,
  ): Promise<void | ApprovalDecisionRecord> {
    return this.run(async () => {
      const requestId = cleanApprovalId(input.requestId, "Approval request id");
      const approved = cleanApprovalBoolean(
        input.approved,
        "Approval decision",
      );
      const actor = cleanApprovalActor(input.actor);
      const reason = cleanApprovalReason(
        input.reason,
        "Approval decision reason",
      );
      const expectedRev = cleanApprovalExpectedRev(
        "expectedRev" in input ? input.expectedRev : undefined,
      );
      if (!approved && input.revisedInput !== undefined) {
        throw new TypeError(
          "revisedInput is only valid with an explicit approval.",
        );
      }
      const revisedInput =
        input.revisedInput === undefined
          ? undefined
          : cleanApprovalInput(input.revisedInput);
      const requests = await this.loadRequests();
      const current = requests.find((candidate) => candidate.id === requestId);
      if (!current) throw new ApprovalNotFoundError(requestId);
      const now = this.timestamp();
      if (current.status !== "pending") {
        throw new ApprovalConflictError(
          "Approval request was already decided: " + requestId,
        );
      }
      if (current.expiresAt !== undefined && now >= current.expiresAt) {
        await this.persistExpirations([current], now);
        throw new ApprovalConflictError(
          "Approval request expired before decision: " + requestId,
        );
      }
      this.assertExpectedRev(current, expectedRev);
      const decision: ApprovalDecisionRecord = {
        version: HOST_PROTOCOL_VERSION,
        id: this.newId("decision"),
        rev: 1,
        requestId,
        approved,
        ...(actor !== undefined ? { actor } : {}),
        ...(reason !== undefined ? { reason } : {}),
        decidedAt: now,
        ...(revisedInput !== undefined ? { revisedInput } : {}),
      };
      const updated: ApprovalRequestRecord = {
        ...current,
        status: approved ? "approved" : "denied",
        decidedAt: now,
        rev: current.rev + 1,
      };
      const batch: Batch = {
        [APPROVAL_COLLECTIONS.requests]: {
          put: [updated],
          expectedRev: { [requestId]: current.rev },
        },
        [APPROVAL_COLLECTIONS.decisions]: { put: [decision] },
      };
      await this.backend.write(batch);
      this.wake(requestId, decision);
      return structuredClone(decision);
    });
  }

  async get(requestId: string): Promise<ApprovalRequestRecord | undefined> {
    const id = cleanApprovalId(requestId, "Approval request id");
    return this.run(async () => {
      await this.refreshExpirations();
      const request = (await this.loadRequests()).find(
        (candidate) => candidate.id === id,
      );
      return request ? structuredClone(request) : undefined;
    });
  }

  async getDecision(
    requestId: string,
  ): Promise<ApprovalDecisionRecord | undefined> {
    const id = cleanApprovalId(requestId, "Approval request id");
    return this.run(async () => {
      await this.refreshExpirations();
      const decision = await this.findDecision(id);
      return decision ? structuredClone(decision) : undefined;
    });
  }

  async list(input: ApprovalListInput = {}): Promise<ApprovalRequestRecord[]> {
    const filters = cleanListInput(input);
    return this.run(async () => {
      await this.refreshExpirations();
      return (await this.loadRequests())
        .filter(
          (request) =>
            filters.status === undefined || request.status === filters.status,
        )
        .filter(
          (request) =>
            filters.method === undefined || request.method === filters.method,
        )
        .filter(
          (request) =>
            filters.projectPath === undefined ||
            request.projectPath === filters.projectPath,
        )
        .filter(
          (request) =>
            filters.workspaceId === undefined ||
            request.workspaceId === filters.workspaceId,
        )
        .filter(
          (request) =>
            filters.threadId === undefined ||
            request.threadId === filters.threadId,
        )
        .filter(
          (request) =>
            filters.runId === undefined || request.runId === filters.runId,
        )
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .slice(0, filters.limit)
        .map((request) => structuredClone(request));
    });
  }

  async listPending(
    input: Omit<ApprovalListInput, "status"> = {},
  ): Promise<ApprovalRequestRecord[]> {
    return this.list({ ...input, status: "pending" });
  }

  async flush(): Promise<void> {
    if (this.closed) return;
    return this.run(() => this.backend.flush());
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const error = new ApprovalClosedError();
    for (const waiterSet of this.waiters.values()) {
      for (const waiter of waiterSet) waiter.reject(error);
    }
    this.waiters.clear();
    this.closePromise = this.tail.then(async () => {
      await this.backend.flush();
      if (this.closeBackend) await this.backend.close?.();
      this.closed = true;
    });
    try {
      await this.closePromise;
    } catch (error) {
      this.closing = false;
      this.closePromise = undefined;
      throw error;
    }
  }

  private async findPersistedApproval(
    action: NormalizedAction,
  ): Promise<ApprovalDecisionRecord | undefined> {
    return this.run(async () => {
      await this.refreshExpirations();
      const requests = await this.loadRequests();
      const matching = requests
        .filter(
          (request) =>
            request.status !== "pending" && this.scopeMatches(request, action),
        )
        .sort(
          (a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0) || b.rev - a.rev,
        );
      if (matching.length === 0) return undefined;
      const latest = matching[0];
      const decision = await this.findDecision(latest.id);
      if (!decision || !this.decisionMatchesRequest(latest, decision))
        return undefined;
      return this.decisionAllowsRecord(
        latest,
        decision,
        action,
        this.timestamp(),
      )
        ? decision
        : undefined;
    });
  }

  private async decisionAllows(
    requestId: string,
    decision: ApprovalDecisionRecord,
    action: NormalizedAction,
  ): Promise<boolean> {
    return this.run(async () => {
      await this.refreshExpirations();
      const request = (await this.loadRequests()).find(
        (candidate) => candidate.id === requestId,
      );
      if (!request || !this.decisionMatchesRequest(request, decision))
        return false;
      return this.decisionAllowsRecord(
        request,
        decision,
        action,
        this.timestamp(),
      );
    });
  }

  private decisionAllowsRecord(
    request: ApprovalRequestRecord,
    decision: ApprovalDecisionRecord,
    action: NormalizedAction,
    now: number,
  ): boolean {
    if (request.status !== "approved" || decision.approved !== true)
      return false;
    if (request.expiresAt !== undefined && now >= request.expiresAt)
      return false;
    if (!this.scopeMatches(request, action)) return false;
    if (decision.revisedInput !== undefined) {
      return (
        canonicalApprovalInput(decision.revisedInput) ===
        canonicalApprovalInput(action.input)
      );
    }
    return true;
  }

  private scopeMatches(
    request: ApprovalRequestRecord,
    action: NormalizedAction,
  ): boolean {
    return (
      request.method === action.method &&
      request.projectPath === action.projectPath &&
      request.workspaceId === action.workspaceId &&
      request.threadId === action.threadId &&
      request.runId === action.runId &&
      request.readOnly === action.readOnly &&
      canonicalApprovalInput(request.input) ===
        canonicalApprovalInput(action.input)
    );
  }

  private decisionMatchesRequest(
    request: ApprovalRequestRecord,
    decision: ApprovalDecisionRecord,
  ): boolean {
    if (
      decision.requestId !== request.id ||
      decision.decidedAt !== request.decidedAt
    )
      return false;
    if (request.status === "approved") return decision.approved;
    if (request.status === "denied") return !decision.approved;
    // Expiry can follow an earlier approval, or can be recorded as a system denial.
    return request.status === "expired";
  }

  private async promptForDecision(
    request: ApprovalRequestRecord,
    options: AuthorizeApprovalOptions,
  ): Promise<ApprovalDecisionRecord> {
    const timeoutMs =
      options.timeoutMs === undefined
        ? this.timeoutMs
        : cleanApprovalTimeout(options.timeoutMs);
    const signal = options.signal;
    const handlerController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let handlerPending = this.handler !== undefined;
    let initialPending = true;

    let waiter: Waiter | undefined;
    const decisionPromise = new Promise<ApprovalDecisionRecord>(
      (resolve, reject) => {
        waiter = { resolve, reject };
        this.addWaiter(request.id, waiter);
      },
    );
    // Prevent UnhandledPromiseRejection if close() rejects the waiter after another racer wins.
    decisionPromise.catch(() => undefined);
    const decisionOutcomePromise: Promise<PromptOutcome> = decisionPromise.then(
      (decision) => ({ kind: "decision" as const, decision }),
    );
    decisionOutcomePromise.catch(() => undefined);
    const initialPromise = this.run(() => this.findDecision(request.id)).then(
      (decision) =>
        decision
          ? { kind: "decision" as const, decision }
          : { kind: "initial" as const },
    );
    initialPromise.catch(() => undefined);
    const handlerPromise =
      this.handler === undefined
        ? undefined
        : Promise.resolve()
            .then(() =>
              this.handler!(structuredClone(request), handlerController.signal),
            )
            .then(
              (value) => ({ kind: "handler" as const, value }),
              (error) => ({ kind: "handlerError" as const, error }),
            );
    const timeoutPromise = new Promise<PromptOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
    });
    const abortPromise = new Promise<PromptOutcome>((resolve) => {
      if (!signal) return;
      onAbort = () =>
        resolve({
          kind: "abort",
          error: new ApprovalAbortedError(request.id, { cause: signal.reason }),
        });
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      while (true) {
        const racers: Promise<PromptOutcome>[] = [
          decisionOutcomePromise,
          timeoutPromise,
          abortPromise,
        ];
        if (initialPending) racers.push(initialPromise);
        if (handlerPending && handlerPromise) racers.push(handlerPromise);
        const outcome = await Promise.race(racers);
        if (outcome.kind === "initial") {
          initialPending = false;
          continue;
        }
        if (outcome.kind === "decision") return outcome.decision;
        if (outcome.kind === "handler") {
          handlerPending = false;
          if (outcome.value === undefined) continue;
          const value = outcome.value;
          if (value.requestId !== undefined && value.requestId !== request.id) {
            throw new ApprovalConflictError(
              "Approval handler returned a decision for another request.",
            );
          }
          return await this.decide({
            requestId: request.id,
            approved: value.approved,
            ...(value.actor !== undefined ? { actor: value.actor } : {}),
            ...(value.reason !== undefined ? { reason: value.reason } : {}),
            ...(value.revisedInput !== undefined
              ? { revisedInput: value.revisedInput }
              : {}),
          });
        }
        if (outcome.kind === "handlerError") {
          handlerPending = false;
          await this.settleWait(request.id, "error").catch(() => undefined);
          throw outcome.error;
        }
        handlerController.abort(
          outcome.kind === "abort"
            ? outcome.error
            : new ApprovalTimeoutError(request.id),
        );
        await this.settleWait(request.id, outcome.kind).catch(() => undefined);
        if (outcome.kind === "timeout")
          throw new ApprovalTimeoutError(request.id);
        throw outcome.error;
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (waiter) this.removeWaiter(request.id, waiter);
      handlerController.abort(new ApprovalClosedError());
    }
  }

  private async settleWait(
    requestId: string,
    kind: "timeout" | "abort" | "error",
  ): Promise<ApprovalDecisionRecord> {
    return this.run(async () => {
      const current = (await this.loadRequests()).find(
        (candidate) => candidate.id === requestId,
      );
      if (!current) throw new ApprovalNotFoundError(requestId);
      if (current.status !== "pending") {
        const existing = await this.findDecision(requestId);
        if (existing) return existing;
        throw new ApprovalConflictError(
          "Approval request was already decided: " + requestId,
        );
      }
      const now = this.timestamp();
      const expired =
        current.expiresAt !== undefined && now >= current.expiresAt;
      const decidedAt = expired ? current.expiresAt! : now;
      const reason = expired
        ? "Approval request expired."
        : kind === "timeout"
          ? "Approval wait timed out."
          : kind === "abort"
            ? "Approval wait was aborted."
            : "Approval handler failed.";
      const decision: ApprovalDecisionRecord = {
        version: HOST_PROTOCOL_VERSION,
        id: this.newId("decision"),
        rev: 1,
        requestId,
        approved: false,
        actor: "system",
        reason,
        decidedAt,
      };
      const updated: ApprovalRequestRecord = {
        ...current,
        status: expired ? "expired" : "denied",
        decidedAt,
        rev: current.rev + 1,
      };
      await this.backend.write({
        [APPROVAL_COLLECTIONS.requests]: {
          put: [updated],
          expectedRev: { [requestId]: current.rev },
        },
        [APPROVAL_COLLECTIONS.decisions]: { put: [decision] },
      });
      this.wake(requestId, decision);
      return structuredClone(decision);
    });
  }

  private async createRequest(
    input: CreateApprovalRequestInput,
  ): Promise<ApprovalRequestRecord> {
    const createdAt = this.timestamp();
    const request: ApprovalRequestRecord = {
      version: HOST_PROTOCOL_VERSION,
      id: this.newId("approval"),
      rev: 1,
      method: cleanApprovalMethod(input.method),
      input: cleanApprovalInput(input.input),
      projectPath: cleanApprovalProjectPath(input.projectPath),
      ...optionalScope(input),
      ...(input.reason !== undefined
        ? {
            reason: cleanApprovalReason(
              input.reason,
              "Approval request reason",
            ),
          }
        : {}),
      status: "pending",
      createdAt,
      expiresAt: cleanApprovalExpiry(
        input.expiresAt ?? createdAt + this.defaultTtlMs,
        createdAt,
      ),
      readOnly: cleanApprovalBoolean(
        input.readOnly ?? false,
        "Approval readOnly",
      ),
    };
    await this.assertNewRequestId(request.id);
    await this.backend.write({
      [APPROVAL_COLLECTIONS.requests]: { put: [request] },
    });
    return structuredClone(request);
  }

  private async createFullRequest(
    input: ApprovalRequest,
  ): Promise<ApprovalRequestRecord> {
    if (input.version !== HOST_PROTOCOL_VERSION)
      throw new TypeError("Unsupported approval protocol version.");
    if (input.status !== "pending")
      throw new TypeError("Only pending approval requests can be submitted.");
    if (input.decidedAt !== undefined)
      throw new TypeError("A pending request cannot have decidedAt.");
    if (input.projectPath === undefined)
      throw new TypeError("Approval projectPath is required.");
    const createdAt = cleanApprovalTimestamp(
      input.createdAt,
      "Approval createdAt",
    );
    const request: ApprovalRequestRecord = {
      version: HOST_PROTOCOL_VERSION,
      id: cleanApprovalId(input.id, "Approval request id"),
      rev: 1,
      method: cleanApprovalMethod(input.method),
      input: cleanApprovalInput(input.input),
      projectPath: cleanApprovalProjectPath(input.projectPath),
      ...optionalScope(input),
      ...(input.reason !== undefined
        ? {
            reason: cleanApprovalReason(
              input.reason,
              "Approval request reason",
            ),
          }
        : {}),
      status: "pending",
      createdAt,
      expiresAt: cleanApprovalExpiry(
        input.expiresAt ?? createdAt + this.defaultTtlMs,
        createdAt,
      ),
      readOnly: false,
    };
    await this.assertNewRequestId(request.id);
    await this.backend.write({
      [APPROVAL_COLLECTIONS.requests]: { put: [request] },
    });
    return structuredClone(request);
  }

  private async assertNewRequestId(id: string): Promise<void> {
    const existing = (await this.loadRequests()).some(
      (request) => request.id === id,
    );
    if (existing)
      throw new ApprovalConflictError(
        "Approval request id already exists: " + id,
      );
  }

  private async refreshExpirations(): Promise<void> {
    const now = this.timestamp();
    const expired = (await this.loadRequests()).filter(
      (request) =>
        (request.status === "pending" || request.status === "approved") &&
        request.expiresAt !== undefined &&
        now >= request.expiresAt,
    );
    if (expired.length > 0) await this.persistExpirations(expired, now);
  }

  private async persistExpirations(
    requests: readonly ApprovalRequestRecord[],
    now: number,
  ): Promise<void> {
    if (requests.length === 0) return;
    const put: ApprovalRequestRecord[] = [];
    const decisions: ApprovalDecisionRecord[] = [];
    const expectedRev: Record<string, number> = {};
    const awakened: ApprovalDecisionRecord[] = [];
    for (const current of requests) {
      if (current.status !== "pending" && current.status !== "approved")
        continue;
      if (current.expiresAt === undefined || now < current.expiresAt) continue;
      const updated: ApprovalRequestRecord = {
        ...current,
        status: "expired",
        decidedAt:
          current.status === "pending" ? current.expiresAt : current.decidedAt,
        rev: current.rev + 1,
      };
      put.push(updated);
      expectedRev[current.id] = current.rev;
      if (current.status === "pending") {
        const decision: ApprovalDecisionRecord = {
          version: HOST_PROTOCOL_VERSION,
          id: this.newId("decision"),
          rev: 1,
          requestId: current.id,
          approved: false,
          actor: "system",
          reason: "Approval request expired.",
          decidedAt: current.expiresAt,
        };
        decisions.push(decision);
        awakened.push(decision);
      }
    }
    if (put.length === 0) return;
    const batch: Batch = {
      [APPROVAL_COLLECTIONS.requests]: { put, expectedRev },
      ...(decisions.length > 0
        ? { [APPROVAL_COLLECTIONS.decisions]: { put: decisions } }
        : {}),
    };
    await this.backend.write(batch);
    for (const decision of awakened) this.wake(decision.requestId, decision);
  }

  private async loadRequests(): Promise<ApprovalRequestRecord[]> {
    const rows = await this.backend.load<ApprovalRequestRecord>(
      APPROVAL_COLLECTIONS.requests,
    );
    return rows.map(validateRequestRecord);
  }

  private async loadDecisions(): Promise<ApprovalDecisionRecord[]> {
    const rows = await this.backend.load<ApprovalDecisionRecord>(
      APPROVAL_COLLECTIONS.decisions,
    );
    return rows.map(validateDecisionRecord);
  }

  private async findDecision(
    requestId: string,
  ): Promise<ApprovalDecisionRecord | undefined> {
    const decisions = (await this.loadDecisions()).filter(
      (decision) => decision.requestId === requestId,
    );
    if (decisions.length > 1)
      throw new Error(
        "Multiple decisions persisted for approval request " + requestId,
      );
    return decisions[0];
  }

  private assertExpectedRev(
    request: ApprovalRequestRecord,
    expected: number | undefined,
  ): void {
    if (expected !== undefined && expected !== request.rev) {
      throw new RevConflict(
        APPROVAL_COLLECTIONS.requests,
        request.id,
        expected,
        request.rev,
      );
    }
  }

  private timestamp(): number {
    const value = this.clock();
    if (!Number.isFinite(value) || value < 0)
      throw new Error("Approval clock returned an invalid timestamp.");
    return cleanApprovalTimestamp(Math.floor(value), "Approval clock");
  }

  private newId(prefix: string): string {
    const id = cleanApprovalId(this.makeId(), "Generated approval id");
    return cleanApprovalId(prefix + "_" + id, "Generated approval record id");
  }

  private addWaiter(requestId: string, waiter: Waiter): void {
    if (this.closed || this.closing) {
      waiter.reject(new ApprovalClosedError());
      return;
    }
    const set = this.waiters.get(requestId) ?? new Set<Waiter>();
    set.add(waiter);
    this.waiters.set(requestId, set);
  }

  private removeWaiter(requestId: string, waiter: Waiter): void {
    const set = this.waiters.get(requestId);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) this.waiters.delete(requestId);
  }

  private wake(requestId: string, decision: ApprovalDecisionRecord): void {
    const set = this.waiters.get(requestId);
    if (!set) return;
    this.waiters.delete(requestId);
    for (const waiter of set) waiter.resolve(structuredClone(decision));
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed || this.closing)
      return Promise.reject(new ApprovalClosedError());
    const next = this.tail.then(operation);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

/** Familiar host adapter alias. */
export { PersistentApprovalPort as FileApprovalPort };

function extractHumanApproval(
  decision: ApprovalDecisionRecord,
): HumanApproval | undefined {
  if (!decision.approved) return undefined;
  try {
    const actor = cleanApprovalActor(decision.actor);
    const reason = cleanApprovalReason(
      decision.reason,
      "Approval decision reason",
    );
    if (!actor || !reason) return undefined;
    return {
      approved: true,
      approver: actor,
      reason,
      approved_at: new Date(decision.decidedAt).toISOString(),
    };
  } catch {
    return undefined;
  }
}

function normalizeAction(action: ApprovalAction): NormalizedAction {
  if (!action || typeof action !== "object")
    throw new TypeError("Approval action is required.");
  if (action.input === undefined) {
    throw new TypeError(
      "Approval input is required; an omitted input is not treated as an empty object.",
    );
  }
  return {
    method: cleanApprovalMethod(action.method),
    input: cleanApprovalInput(action.input),
    projectPath: cleanApprovalProjectPath(action.projectPath),
    workspaceId: cleanApprovalScopeId(
      action.workspaceId,
      "Approval workspace id",
    ),
    threadId: cleanApprovalScopeId(action.threadId, "Approval thread id"),
    runId: cleanApprovalScopeId(action.runId, "Approval run id"),
    readOnly: cleanApprovalBoolean(action.readOnly, "Approval readOnly"),
  };
}

function optionalScope(input: {
  workspaceId?: string;
  threadId?: string;
  runId?: string;
}): Pick<ApprovalRequest, "workspaceId" | "threadId" | "runId"> {
  const workspaceId = cleanApprovalScopeId(
    input.workspaceId,
    "Approval workspace id",
  );
  const threadId = cleanApprovalScopeId(input.threadId, "Approval thread id");
  const runId = cleanApprovalScopeId(input.runId, "Approval run id");
  return {
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(runId !== undefined ? { runId } : {}),
  };
}

function cleanListInput(input: ApprovalListInput) {
  return {
    status:
      input.status === undefined
        ? undefined
        : cleanApprovalStatus(input.status),
    method:
      input.method === undefined
        ? undefined
        : cleanApprovalMethod(input.method),
    projectPath:
      input.projectPath === undefined
        ? undefined
        : cleanApprovalProjectPath(input.projectPath),
    workspaceId: cleanApprovalScopeId(
      input.workspaceId,
      "Approval workspace id",
    ),
    threadId: cleanApprovalScopeId(input.threadId, "Approval thread id"),
    runId: cleanApprovalScopeId(input.runId, "Approval run id"),
    limit: cleanApprovalLimit(input.limit),
  };
}

function isFullApprovalRequest(
  input: ApprovalRequest | CreateApprovalRequestInput,
): input is ApprovalRequest {
  return (
    "version" in input ||
    "status" in input ||
    "createdAt" in input ||
    "id" in input
  );
}

function validateRequestRecord(
  row: ApprovalRequestRecord,
): ApprovalRequestRecord {
  if (
    !row ||
    typeof row !== "object" ||
    row.version !== HOST_PROTOCOL_VERSION
  ) {
    throw new Error("Unsupported approval request record.");
  }
  const id = cleanApprovalId(row.id, "Persisted approval request id");
  if (row.projectPath === undefined)
    throw new Error("Persisted approval request lacks projectPath.");
  const rev = row.rev;
  if (!Number.isSafeInteger(rev) || rev < 1)
    throw new Error("Invalid approval request revision.");
  const createdAt = cleanApprovalTimestamp(
    row.createdAt,
    "Persisted approval createdAt",
  );
  const expiresAt = cleanApprovalExpiry(row.expiresAt, createdAt);
  const status = cleanApprovalStatus(row.status);
  const decidedAt =
    row.decidedAt === undefined
      ? undefined
      : cleanApprovalTimestamp(row.decidedAt, "Persisted approval decidedAt");
  if (status === "pending" && decidedAt !== undefined)
    throw new Error("Pending approval has a decision timestamp.");
  if (status !== "pending" && decidedAt === undefined)
    throw new Error("Decided approval lacks decidedAt.");
  if (decidedAt !== undefined && decidedAt < createdAt)
    throw new Error("Approval decision predates creation.");
  if (decidedAt !== undefined && expiresAt !== undefined) {
    if (
      decidedAt > expiresAt ||
      (status !== "expired" && decidedAt === expiresAt)
    ) {
      throw new Error("Approval decision is outside its expiry window.");
    }
  }
  return {
    version: HOST_PROTOCOL_VERSION,
    id,
    rev,
    method: cleanApprovalMethod(row.method),
    input: cleanApprovalInput(row.input),
    projectPath: cleanApprovalProjectPath(row.projectPath),
    ...optionalScope(row),
    ...(row.reason !== undefined
      ? { reason: cleanApprovalReason(row.reason, "Persisted approval reason") }
      : {}),
    status,
    createdAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(decidedAt !== undefined ? { decidedAt } : {}),
    readOnly:
      row.readOnly === undefined
        ? false
        : cleanApprovalBoolean(row.readOnly, "Persisted readOnly"),
  };
}

function validateDecisionRecord(
  row: ApprovalDecisionRecord,
): ApprovalDecisionRecord {
  if (
    !row ||
    typeof row !== "object" ||
    row.version !== HOST_PROTOCOL_VERSION
  ) {
    throw new Error("Unsupported approval decision record.");
  }
  const rev = row.rev;
  if (!Number.isSafeInteger(rev) || rev < 1)
    throw new Error("Invalid approval decision revision.");
  const approved = cleanApprovalBoolean(
    row.approved,
    "Persisted approval decision",
  );
  if (!approved && row.revisedInput !== undefined)
    throw new Error("Denial contains revisedInput.");
  return {
    version: HOST_PROTOCOL_VERSION,
    id: cleanApprovalId(row.id, "Persisted approval decision id"),
    rev,
    requestId: cleanApprovalId(row.requestId, "Persisted decision request id"),
    approved,
    ...(row.actor !== undefined
      ? { actor: cleanApprovalActor(row.actor) }
      : {}),
    ...(row.reason !== undefined
      ? { reason: cleanApprovalReason(row.reason, "Persisted decision reason") }
      : {}),
    decidedAt: cleanApprovalTimestamp(
      row.decidedAt,
      "Persisted decision decidedAt",
    ),
    ...(row.revisedInput !== undefined
      ? { revisedInput: cleanApprovalInput(row.revisedInput) }
      : {}),
  };
}
