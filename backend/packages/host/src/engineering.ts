import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  createInterface,
  type Interface as ReadlineInterface,
} from "node:readline";
import {
  EngineeringController,
  EngineeringSession,
  type HostPorts,
} from "@engbench/core";
import type {
  EngineeringMethod,
  EngineeringRequestOptions,
  EngineeringRpc,
} from "@engbench/protocol";
import {
  createFileHostRuntime,
  type FileHostRuntime,
  type FileHostRuntimeOptions,
} from "./runtime/index.ts";

const MAX_STDERR_BYTES = 64 * 1024;
const MAX_EXIT_STDERR_BYTES = 2 * 1024;
const MAX_RPC_ERROR_DATA_CHARS = 512;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const DEFAULT_CLOSE_GRACE_MS = 2_000;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  abort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}
interface RpcMessage {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function tailStderr(stderr: string, maxChars = MAX_EXIT_STDERR_BYTES): string {
  const trimmed = stderr.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return "...(truncated)\n" + trimmed.slice(-maxChars);
}

function formatJsonRpcError(error: NonNullable<RpcMessage["error"]>): string {
  const base = error.message ?? "MCP request failed";
  const parts: string[] = [
    error.code !== undefined ? `[code ${error.code}] ${base}` : base,
  ];
  if (error.data !== undefined) {
    let dataText: string;
    if (typeof error.data === "string") {
      dataText = error.data;
    } else {
      try {
        dataText = JSON.stringify(error.data);
      } catch {
        dataText = String(error.data);
      }
    }
    if (dataText.length > MAX_RPC_ERROR_DATA_CHARS) {
      dataText = dataText.slice(0, MAX_RPC_ERROR_DATA_CHARS) + "...(truncated)";
    }
    parts.push(`data: ${dataText}`);
  }
  return parts.join(" — ");
}

function formatMcpToolError(method: string, result: McpToolResult): string {
  const texts = (result.content ?? [])
    .filter(
      (item): item is { type: "text"; text: string } =>
        item?.type === "text" &&
        typeof item.text === "string" &&
        item.text.length > 0,
    )
    .map((item) => item.text);
  const detail =
    texts.length > 0
      ? texts.join("\n")
      : JSON.stringify(result.content ?? result);
  return `${method} failed: ${detail}`;
}

interface McpToolResult {
  isError?: boolean;
  content?: Array<{ type?: string; text?: unknown }>;
  structuredContent?: Record<string, unknown> & { result?: unknown };
}

/**
 * Non-credential platform and Node/uv/Python runtime variables needed by the stdio child.
 * Index URLs, tokens, passwords, and arbitrary parent secrets are deliberately excluded;
 * callers must opt into any additional value through StdioMcpEngineeringRpc options.env.
 */
export const STDIO_MCP_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "OS",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_ARCHITEW6432",
  "PROCESSOR_IDENTIFIER",
  "PROCESSOR_LEVEL",
  "PROCESSOR_REVISION",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_NO_WARNINGS",
  "PYTHONHOME",
  "PYTHONPATH",
  "PYTHONUSERBASE",
  "PYTHONIOENCODING",
  "PYTHONUNBUFFERED",
  "PYTHONDONTWRITEBYTECODE",
  "PYTHONHASHSEED",
  "VIRTUAL_ENV",
  "UV_CACHE_DIR",
  "UV_CONFIG_FILE",
  "UV_NO_CONFIG",
  "UV_OFFLINE",
  "UV_PYTHON",
  "UV_PYTHON_INSTALL_DIR",
  "UV_PROJECT_ENVIRONMENT",
  "UV_SYSTEM_PYTHON",
  "UV_HTTP_TIMEOUT",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
] as const;
const ENV_ALLOWLIST = new Set<string>(STDIO_MCP_ENV_ALLOWLIST);

function mcpEnvironment(
  explicit: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const allowedKey = process.platform === "win32" ? key.toUpperCase() : key;
    if (value !== undefined && ENV_ALLOWLIST.has(allowedKey)) env[key] = value;
  }
  for (const [key, value] of Object.entries(explicit ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** Minimal MCP stdio transport used by the local host, not by the UI. */
export class StdioMcpEngineeringRpc implements EngineeringRpc {
  private child: ChildProcessWithoutNullStreams | undefined;
  private rl: ReadlineInterface | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private initializing: Promise<void> | undefined;
  private stderr = "";

  constructor(
    private readonly options: {
      command?: string;
      args?: string[];
      cwd?: string;
      /** Explicit additions/overrides; undefined values remove an allowlisted variable. */
      env?: NodeJS.ProcessEnv;
      /** Timeout for the MCP initialize handshake in ms (default: 30000). */
      initTimeoutMs?: number;
      /** Timeout for individual MCP tool calls in ms (default: 120000). */
      callTimeoutMs?: number;
      /** Grace period in ms after SIGTERM before escalating to SIGKILL on close (default: 2000). */
      closeGraceMs?: number;
    } = {},
  ) {}

  private start(): void {
    if (this.child) return;
    this.stderr = "";
    const child = spawn(
      this.options.command ?? "uv",
      this.options.args ?? ["run", "--package", "eng-mcp", "eng-mcp"],
      {
        cwd: this.options.cwd,
        env: mcpEnvironment(this.options.env),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child = child;
    const rl = createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on("line", (line) => this.onLine(line));
    child.stdin.on("error", (error) => {
      const isCurrent = this.child === child;
      this.detachChild(child, rl);
      if (isCurrent) this.failAll(error);
    });
    child.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
      if (this.stderr.length > MAX_STDERR_BYTES) {
        this.stderr = this.stderr.slice(-MAX_STDERR_BYTES);
      }
    });
    child.on("error", (error) => {
      const isCurrent = this.child === child;
      this.detachChild(child, rl);
      if (isCurrent) this.failAll(error);
    });
    child.on("exit", (code, signal) => {
      const isCurrent = this.child === child;
      this.detachChild(child, rl);
      if (!isCurrent) return;
      const detail = tailStderr(this.stderr);
      const status = String(code ?? signal ?? "unknown");
      this.failAll(
        new Error(
          `MCP server exited (${status}) and will restart on the next tool call.` +
            (detail ? ` Stderr:\n${detail}` : ""),
        ),
      );
    });
  }

  private detachChild(
    child: ChildProcessWithoutNullStreams,
    rl: ReadlineInterface,
  ): void {
    rl.close();
    if (this.rl === rl) this.rl = undefined;
    if (this.child === child) {
      this.child = undefined;
      this.initializing = undefined;
    }
  }

  private takePending(id: number): PendingCall | undefined {
    const pending = this.pending.get(id);
    if (!pending) return undefined;
    this.pending.delete(id);
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    if (pending.signal && pending.abort) {
      pending.signal.removeEventListener("abort", pending.abort);
    }
    return pending;
  }

  private failAll(error: Error): void {
    for (const id of [...this.pending.keys()]) {
      this.takePending(id)?.reject(error);
    }
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (message.id === undefined) return;
    // Cancellation removes the pending entry, so late results are ignored here.
    const pending = this.takePending(message.id);
    if (!pending) return;
    if (message.error)
      pending.reject(new Error(formatJsonRpcError(message.error)));
    else pending.resolve(message.result);
  }

  private send(message: Record<string, unknown>): void {
    this.start();
    this.child!.stdin.write(JSON.stringify(message) + "\n");
  }

  private notifyCancelled(id: number, reason: unknown): void {
    const child = this.child;
    if (!child?.stdin.writable) return;
    const message =
      reason instanceof Error
        ? reason.message
        : typeof reason === "string"
          ? reason
          : undefined;
    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id, ...(message ? { reason: message } : {}) },
        }) + "\n",
      );
    } catch {
      // The request is already rejected; a broken notification must not affect other calls.
    }
  }

  private call<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
    displayLabel?: string,
  ): Promise<T> {
    if (signal?.aborted)
      return Promise.reject(
        signal.reason ?? new Error("MCP request cancelled"),
      );
    const id = this.nextId++;
    const effectiveTimeout =
      timeoutMs ?? this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      const pending: PendingCall = {
        resolve: (value) => resolve(value as T),
        reject,
        signal,
      };
      this.pending.set(id, pending);
      const abort = (): void => {
        if (!this.takePending(id)) return;
        this.notifyCancelled(id, signal?.reason);
        reject(signal?.reason ?? new Error("MCP request cancelled"));
      };
      pending.abort = abort;
      signal?.addEventListener("abort", abort, { once: true });
      if (effectiveTimeout > 0 && Number.isFinite(effectiveTimeout)) {
        pending.timer = setTimeout(() => {
          if (!this.takePending(id)) return;
          this.notifyCancelled(id, "timeout");
          const timeoutMessage =
            method === "tools/call" && displayLabel
              ? `Engineering tool "${displayLabel}" timed out after ${effectiveTimeout}ms; the operation may still be running — inspect project/run state before retrying.`
              : `MCP request "${displayLabel ?? method}" timed out after ${effectiveTimeout}ms`;
          reject(new Error(timeoutMessage));
        }, effectiveTimeout);
        pending.timer.unref?.();
      }
      if (signal?.aborted) {
        abort();
        return;
      }
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        if (this.takePending(id)) reject(error);
      }
    });
  }

  private async initializeTransport(): Promise<void> {
    await this.call(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "@engbench/host", version: "0.1.0" },
      },
      undefined,
      this.options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS,
    );
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  private async initialize(): Promise<void> {
    // Initialization is shared by all callers. A caller can stop waiting via its own signal,
    // but must not cancel an initialize needed by another caller on the same transport.
    const initializing = (this.initializing ??= this.initializeTransport());
    try {
      await initializing;
    } catch (error) {
      if (this.initializing === initializing) this.initializing = undefined;
      throw error;
    }
  }

  async request<T = unknown>(
    method: EngineeringMethod,
    params: Record<string, unknown>,
    options: EngineeringRequestOptions = {},
  ): Promise<T> {
    const signal = options.signal;
    signal?.throwIfAborted();
    await waitForAbort(this.initialize(), signal);
    signal?.throwIfAborted();
    const result = await this.call<McpToolResult>(
      "tools/call",
      { name: method, arguments: params },
      signal,
      undefined,
      method,
    );
    signal?.throwIfAborted();
    if (result?.isError) {
      throw new Error(formatMcpToolError(method, result));
    }
    if (result?.structuredContent?.result !== undefined)
      return result.structuredContent.result as T;
    if (result?.structuredContent !== undefined)
      return result.structuredContent as T;
    const text = result?.content?.find((item) => item.type === "text")?.text;
    if (typeof text === "string") {
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as T;
      }
    }
    return result as T;
  }

  async close(): Promise<void> {
    const child = this.child;
    const rl = this.rl;
    this.child = undefined;
    this.rl = undefined;
    this.initializing = undefined;
    rl?.close();
    this.failAll(new Error("MCP client closed"));
    // Only the exact child spawned by this instance is ever signalled.
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exitPromise = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("close", () => resolve());
    });
    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // Process may have already exited.
    }
    const graceMs = this.options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
    if (graceMs <= 0) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      exitPromise.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), graceMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          const killTimer = setTimeout(resolve, 500);
          killTimer.unref?.();
        }),
      ]);
    }
  }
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

/** Local project workspace implementation; engineering mutation still goes through MCP. */
export class LocalWorkspace {
  constructor(private readonly cwd?: string) {}

  async open(projectPath: string) {
    const root = this.cwd
      ? path.resolve(this.cwd, projectPath)
      : path.resolve(projectPath);
    const info = await stat(path.join(root, "spine.yaml"));
    if (!info.isFile()) throw new Error("spine.yaml is not a file");
    return {
      id: createHash("sha256").update(root).digest("hex").slice(0, 16),
      root,
      name: path.basename(root),
    };
  }
}

export interface CreateEngineeringHostOptions {
  /** Caller-owned engineering transport. The host never closes an injected RPC. */
  rpc?: EngineeringRpc;
  command?: string;
  args?: string[];
  cwd?: string;
  /** Explicit environment additions for the owned stdio transport. */
  env?: NodeJS.ProcessEnv;
  /** Custom ports for the legacy, no-runtime composition. */
  ports?: HostPorts;
  /** Create a file runtime and compose its agent with this host's EngineeringSession. */
  fileRuntime?: FileHostRuntimeOptions;
  /** Caller-owned file runtime. Its already-composed agent wiring is retained and the host never closes it. */
  runtime?: FileHostRuntime;
}

/**
 * Compose the host-only engineering transport with an approval-aware session and,
 * optionally, the persistent host router. Custom ports and runtime ports are never
 * ambiguously merged: configuring both is rejected.
 */
export function createEngineeringHost(
  options: CreateEngineeringHostOptions = {},
) {
  if (options.fileRuntime && options.runtime) {
    throw new TypeError("Configure exactly one of fileRuntime or runtime.");
  }
  if ((options.fileRuntime || options.runtime) && options.ports) {
    throw new TypeError(
      "Custom ports cannot be combined with fileRuntime or runtime; use the runtime ports.",
    );
  }
  if (options.fileRuntime?.sessionRpc !== undefined) {
    throw new TypeError(
      "fileRuntime.sessionRpc is managed by createEngineeringHost; inject the engineering rpc instead.",
    );
  }

  const ownedTransport =
    options.rpc === undefined
      ? new StdioMcpEngineeringRpc({
          command: options.command,
          args: options.args,
          cwd: options.cwd,
          env: options.env,
        })
      : undefined;
  const transport = options.rpc ?? ownedTransport!;
  const controller = new EngineeringController(transport);
  let session: EngineeringSession | undefined;
  const ownedRuntime = options.fileRuntime
    ? createFileHostRuntime({
        cwd: options.cwd,
        ...options.fileRuntime,
        // The runtime invokes this after constructing its ports and before constructing
        // the agent. Creating the session here breaks the initialization cycle and gives
        // the agent the exact same approval-aware wrapper returned to engineering callers.
        sessionRpc: (ports) => {
          session = new EngineeringSession(controller, ports);
          return session.agentRpc;
        },
      })
    : undefined;
  const runtime = options.runtime ?? ownedRuntime;

  const ports = runtime?.ports ?? options.ports ?? {};
  const engineeringSession =
    session ?? new EngineeringSession(controller, ports);
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      const errors: unknown[] = [];
      const attempt = async (
        operation: () => Promise<unknown>,
      ): Promise<void> => {
        try {
          await operation();
        } catch (error) {
          errors.push(error);
        }
      };
      if (ownedRuntime) await attempt(() => ownedRuntime.close());
      if (ownedTransport) await attempt(() => ownedTransport.close());
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(
          errors,
          "One or more engineering host components failed to close.",
        );
      }
    })();
    return closePromise;
  };

  return {
    // Inject this approval-aware RPC into the UI/agent, never the raw transport.
    rpc: engineeringSession.rpc,
    hostRpc: runtime?.router,
    eventBus: runtime?.eventBus,
    onEvent: runtime?.onEvent,
    prepareForRestart: runtime?.prepareForRestart,
    transport,
    controller,
    session: engineeringSession,
    runtime,
    ports,
    workspace: runtime ? runtime.workspace : new LocalWorkspace(options.cwd),
    close,
  };
}

export * from "./storage/index.ts";
export * from "./storage/pg/index.ts";
export * from "./workspaces/index.ts";
export * from "./threads/index.ts";
export * from "./memory/index.ts";
export * from "./bots/index.ts";
export * from "./approvals/index.ts";
export * from "./agent/index.ts";
export * from "./runtime/index.ts";
