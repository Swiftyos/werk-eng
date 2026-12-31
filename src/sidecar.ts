import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, open, realpath, stat } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net, { type Socket } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const APPROVAL_TTL_MS = 600_000;
const CALL_TIMEOUT_MS = 3_600_000;
const HOST_ACTOR = Object.freeze({
  id: "engbench-toolkit-sidecar",
  memoryActor: "user",
});
const PUBLIC_OPTION_KEYS = new Set([
  "__trustedAgent",
  "scope",
  "trustedScope",
  "cadMcpApprovalPolicy",
  "cad_mcp_approval_policy",
  "onDispatch",
]);
const OPTIONAL_PROJECT_METHODS = new Set([
  "eng_list_adapters",
  "eng_probe_adapters",
]);
const WORKSHOP_ONLY_METHODS = new Set(["eng_validate_workshop"]);
const REQUIRED_WORKSHOP_METHODS = new Set([
  "eng_validate_workshop",
  "eng_evaluate_workshop",
  "eng_generate_traveler",
  "eng_execute_hardware",
]);
const FILE_ROOTS = new Set([
  "scripts",
  "artifacts",
  "runs",
  "parts",
  "electronics",
  "workshops",
]);
const ROOT_FILES = new Set(["spine.yaml", "requirements.yaml", "workshop.yaml"]);

interface RootRecord {
  configured: string;
  real: string;
}

interface ValidatePathOptions {
  allowMissing?: boolean;
  expectedType?: "any" | "directory" | "file";
}

interface SidecarContext {
  token: string;
  root: string;
  projectRoots: string[];
  rootRecords: RootRecord[];
  methods: readonly string[];
  writeMethods: Set<string>;
  host: {
    rpc: {
      request(method: string, params: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>;
    };
    runtime: {
      approvals: {
        request(input: Record<string, unknown>): Promise<{ id: string; rev?: number }>;
        decide(input: Record<string, unknown>): Promise<unknown>;
      };
    };
    close(): Promise<void>;
  };
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new HttpError(400, "invalid_body", `${label} must be a JSON object`);
  }
  return value;
}

function requireExactKeys(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new HttpError(400, "invalid_body", `${label} contains an unsupported field`);
    }
  }
}

function requiredText(value: unknown, label: string, maximum: number, rejectControls = false): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maximum ||
    (rejectControls && /[\u0000-\u001f\u007f]/.test(value))
  ) {
    throw new HttpError(400, "invalid_body", `${label} is invalid`);
  }
  return value;
}

function absoluteEnv(name: string): string {
  const value = process.env[name];
  if (!value || !path.isAbsolute(value) || value.includes("\0")) {
    throw new Error(`${name} must be a nonempty absolute path`);
  }
  return path.resolve(value);
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

async function directoryExists(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

async function loadRootRecords(configuredRoots: string[]): Promise<RootRecord[]> {
  return Promise.all(
    configuredRoots.map(async (configured: string) => {
      let real;
      try {
        real = await realpath(configured);
      } catch {
        throw new Error("Each ENGBENCH_PROJECT_ROOTS entry must exist");
      }
      if (!(await directoryExists(real))) {
        throw new Error("Each ENGBENCH_PROJECT_ROOTS entry must be a directory");
      }
      return { configured, real: path.resolve(real) };
    }),
  );
}

function assertLexicallyConfined(candidate: string, rootRecords: RootRecord[]): string {
  const normalized = path.resolve(candidate);
  if (!rootRecords.some((root: RootRecord) => isWithin(root.configured, normalized))) {
    throw new HttpError(403, "path_forbidden", "Path is outside the allowed project roots");
  }
  return normalized;
}

async function validateAbsolutePath(
  value: unknown,
  label: string,
  rootRecords: RootRecord[],
  options: ValidatePathOptions = {},
): Promise<string> {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\0") ||
    !path.isAbsolute(value)
  ) {
    throw new HttpError(400, "invalid_path", `${label} must be an absolute path`);
  }
  const normalized = assertLexicallyConfined(value, rootRecords);
  const allowMissing = options.allowMissing === true;
  const expectedType = options.expectedType ?? "any";
  let existing = normalized;
  let resolved;

  while (true) {
    try {
      resolved = await realpath(existing);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (!allowMissing || (code !== "ENOENT" && code !== "ENOTDIR")) {
        throw new HttpError(400, "invalid_path", `${label} cannot be resolved`);
      }
      const parent = path.dirname(existing);
      if (parent === existing) {
        throw new HttpError(403, "path_forbidden", `${label} has no confined existing parent`);
      }
      existing = parent;
    }
  }

  let information;
  try {
    information = await stat(resolved);
  } catch {
    throw new HttpError(400, "invalid_path", `${label} cannot be inspected`);
  }
  const typeMatches =
    expectedType === "any" ||
    (expectedType === "directory" && information.isDirectory()) ||
    (expectedType === "file" && information.isFile());
  if (!typeMatches || (allowMissing && existing !== normalized && !information.isDirectory())) {
    throw new HttpError(400, "invalid_path", `${label} has the wrong file type`);
  }
  if (!rootRecords.some((root: RootRecord) => isWithin(root.real, path.resolve(resolved)))) {
    throw new HttpError(403, "path_forbidden", `${label} resolves outside the allowed project roots`);
  }
  return path.resolve(resolved);
}

async function validateEngineeringParams(
  method: string,
  params: Record<string, unknown>,
  rootRecords: RootRecord[],
  writeMethods: Set<string>,
): Promise<void> {
  requireRecord(params, "params");
  for (const key of Object.keys(params)) {
    if (PUBLIC_OPTION_KEYS.has(key)) {
      throw new HttpError(400, "forbidden_option", "Trusted request options are not accepted");
    }
  }
  if (method === "eng_execute_hardware" && "approval" in params) {
    throw new HttpError(400, "forbidden_option", "Caller-supplied hardware approval is forbidden");
  }

  const hasProject = Object.hasOwn(params, "project_path");
  const project = params.project_path;
  const projectOptional =
    OPTIONAL_PROJECT_METHODS.has(method) || WORKSHOP_ONLY_METHODS.has(method);
  if (!projectOptional && (!hasProject || project === null || project === undefined)) {
    throw new HttpError(400, "invalid_path", "project_path is required");
  }
  if (hasProject && project !== null && project !== undefined) {
    await validateAbsolutePath(project, "project_path", rootRecords, {
      allowMissing: method === "eng_create_project",
      expectedType: "directory",
    });
  } else if (!projectOptional) {
    throw new HttpError(400, "invalid_path", "project_path is required");
  }

  const hasWorkshop = Object.hasOwn(params, "workshop_path");
  const workshop = params.workshop_path;
  if (
    REQUIRED_WORKSHOP_METHODS.has(method) &&
    (!hasWorkshop || workshop === null || workshop === undefined)
  ) {
    throw new HttpError(400, "invalid_path", "workshop_path is required");
  }
  if (hasWorkshop && workshop !== null && workshop !== undefined) {
    await validateAbsolutePath(workshop, "workshop_path", rootRecords, {
      expectedType: "file",
    });
  }

  if (writeMethods.has(method) && !projectOptional) {
    // Every current write has project_path; this also keeps approval routing nonempty.
    requiredText(project, "project_path", 4096, true);
  }
}

function approvalProjectPath(params: Record<string, unknown>): string {
  const value = params.project_path ?? params.projectPath ?? "";
  return typeof value === "string" ? value : String(value);
}

function optionalScope(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function approvalScope(params: Record<string, unknown>): Record<string, string | undefined> {
  return {
    workspaceId: optionalScope(params.workspace_id ?? params.workspaceId),
    threadId: optionalScope(params.thread_id ?? params.threadId),
    runId: optionalScope(params.run_id ?? params.runId),
  };
}

function safeRelativeFile(value: unknown): string[] {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\0") ||
    value.includes("\\") ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value)
  ) {
    throw new HttpError(400, "invalid_path", "File path must be project-relative");
  }
  const components = value.split("/");
  if (
    components.some(
      (component) =>
        !component ||
        component === "." ||
        component === ".." ||
        component.startsWith(".") ||
        component.toLowerCase() === "node_modules",
    )
  ) {
    throw new HttpError(400, "invalid_path", "File path contains a forbidden component");
  }
  const allowed =
    (components.length === 1 && ROOT_FILES.has(components[0])) ||
    (components.length > 1 && FILE_ROOTS.has(components[0]));
  if (!allowed) {
    throw new HttpError(403, "file_forbidden", "File type or location is not allowed");
  }
  const basename = (components.at(-1) ?? "").toLowerCase();
  const sensitive =
    /(^|[._-])(env|credentials?|secrets?|passwords?|passwd|tokens?|api[_-]?key|private[_-]?key|keys?|keychains?)([._-]|$)/.test(
      basename,
    ) ||
    /\.(env|pem|key|p12|pfx|jks|keystore|keychain|kdb|kdbx)$/.test(basename) ||
    /^id_(rsa|dsa|ecdsa|ed25519)([._-]|$)/.test(basename);
  if (sensitive) {
    throw new HttpError(403, "file_forbidden", "Credential and key files are not allowed");
  }
  return components;
}

async function readBoundedFile(filePath: string, signal?: AbortSignal): Promise<Buffer> {
  let information;
  try {
    information = await stat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "EACCES") {
      throw new HttpError(403, "file_forbidden", "File cannot be read");
    }
    throw new HttpError(404, "not_found", "File not found");
  }
  if (!information.isFile()) {
    throw new HttpError(400, "invalid_path", "Requested path is not a regular file");
  }
  if (information.size > MAX_FILE_BYTES) {
    throw new HttpError(413, "file_too_large", "File exceeds the 25 MiB limit");
  }

  let handle;
  try {
    handle = await open(filePath, "r");
    const chunks = [];
    let size = 0;
    while (size <= MAX_FILE_BYTES) {
      signal?.throwIfAborted();
      const length = Math.min(1024 * 1024, MAX_FILE_BYTES + 1 - size);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
    if (size > MAX_FILE_BYTES) {
      throw new HttpError(413, "file_too_large", "File exceeds the 25 MiB limit");
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (signal?.aborted) {
      throw new HttpError(408, "cancelled", "Request was cancelled");
    }
    throw new HttpError(403, "file_forbidden", "File cannot be read");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function mediaType(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  return (
    {
      ".yaml": "application/yaml",
      ".yml": "application/yaml",
      ".json": "application/json",
      ".py": "text/x-python; charset=utf-8",
      ".txt": "text/plain; charset=utf-8",
      ".md": "text/markdown; charset=utf-8",
      ".csv": "text/csv; charset=utf-8",
      ".xml": "application/xml",
      ".mjcf": "application/xml",
      ".step": "model/step",
      ".stp": "model/step",
      ".stl": "model/stl",
      ".gltf": "model/gltf+json",
      ".glb": "model/gltf-binary",
      ".usd": "model/usd",
      ".usda": "model/usd+a",
      ".usdc": "model/usd+c",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".svg": "image/svg+xml",
      ".pdf": "application/pdf",
      ".zip": "application/zip",
    }[extension] ?? "application/octet-stream"
  );
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const contentType = String(req.headers["content-type"] ?? "").split(";", 1)[0].trim();
  if (contentType.toLowerCase() !== "application/json") {
    throw new HttpError(415, "invalid_content_type", "Content-Type must be application/json");
  }
  const contentLength = req.headers["content-length"];
  if (contentLength !== undefined) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new HttpError(400, "invalid_body", "Invalid Content-Length");
    }
    if (length > MAX_JSON_BYTES) {
      req.resume();
      throw new HttpError(413, "body_too_large", "JSON body exceeds the 8 MiB limit");
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_JSON_BYTES) {
        settled = true;
        chunks.length = 0;
        req.removeAllListeners("data");
        req.resume();
        reject(new HttpError(413, "body_too_large", "JSON body exceeds the 8 MiB limit"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks, size).toString("utf8");
        if (!text) throw new Error("empty");
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, "invalid_json", "Request body must be valid JSON"));
      }
    });
    req.on("aborted", () => {
      if (settled) return;
      settled = true;
      reject(new HttpError(400, "invalid_body", "Request body was interrupted"));
    });
    req.on("error", () => {
      if (settled) return;
      settled = true;
      reject(new HttpError(400, "invalid_body", "Request body could not be read"));
    });
  });
}

function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.startsWith("::ffff:") ? address.slice(7) : address;
  if (normalized === "::1") return true;
  return net.isIPv4(normalized) && normalized.split(".", 1)[0] === "127";
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
  });
  res.end(payload);
}

async function routeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: SidecarContext,
  signal: AbortSignal,
): Promise<void> {
  const { token, root, projectRoots, rootRecords, methods, writeMethods, host } = context;
  if (!isLoopback(req.socket.remoteAddress)) {
    throw new HttpError(403, "loopback_required", "Loopback peers only");
  }
  const fetchSite = req.headers["sec-fetch-site"];
  if (
    req.headers.origin !== undefined ||
    req.headers["access-control-request-method"] !== undefined ||
    (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none")
  ) {
    throw new HttpError(403, "cross_origin_forbidden", "Cross-origin requests are forbidden");
  }
  if (!authorized(req, token)) {
    throw new HttpError(401, "unauthorized", "Valid bearer authorization is required");
  }

  let url;
  try {
    url = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    throw new HttpError(400, "invalid_url", "Invalid request URL");
  }
  if (url.origin !== "http://127.0.0.1") {
    throw new HttpError(400, "invalid_url", "Invalid request URL");
  }

  if (url.pathname === "/health") {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      throw new HttpError(405, "method_not_allowed", "Method not allowed");
    }
    sendJson(res, 200, {
      ok: true,
      root,
      projectRoots,
      methods,
      writeMethods: methods.filter((method: string) => writeMethods.has(method)),
    });
    return;
  }
  if (!["/roots", "/approval", "/engineering", "/file"].includes(url.pathname)) {
    throw new HttpError(404, "not_found", "Not found");
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    throw new HttpError(405, "method_not_allowed", "Method not allowed");
  }
  const body = requireRecord(await readJson(req), "Request body");

  if (url.pathname === "/roots") {
    requireExactKeys(body, new Set(["roots"]), "Request body");
    if (!Array.isArray(body.roots) || body.roots.length === 0) {
      throw new HttpError(400, "invalid_roots", "roots must be a nonempty array of absolute directories");
    }
    const nextRoots: string[] = [];
    for (const entry of body.roots) {
      if (typeof entry !== "string" || !entry.trim() || entry.includes("\0") || !path.isAbsolute(entry.trim())) {
        throw new HttpError(400, "invalid_roots", "Every root must be an absolute path");
      }
      const normalized = path.resolve(entry.trim());
      if (!nextRoots.includes(normalized)) nextRoots.push(normalized);
    }
    let nextRecords;
    try {
      nextRecords = await loadRootRecords(nextRoots);
    } catch (error) {
      throw new HttpError(
        400,
        "invalid_roots",
        error instanceof Error ? error.message : "Failed to validate project roots",
      );
    }
    context.projectRoots = nextRoots;
    context.rootRecords = nextRecords;
    sendJson(res, 200, { ok: true, projectRoots: context.projectRoots });
    return;
  }

  if (url.pathname === "/approval") {
    requireExactKeys(body, new Set(["method", "params", "actor", "reason", "approved"]), "Request body");
    const method = body.method;
    const params = requireRecord(body.params, "params");
    if (typeof method !== "string" || !writeMethods.has(method)) {
      throw new HttpError(403, "method_forbidden", "Only engineering write methods can be approved");
    }
    const actor = requiredText(body.actor, "actor", 200, true);
    const reason = requiredText(body.reason, "reason", 1000);
    if (body.approved !== true) {
      throw new HttpError(400, "invalid_approval", "approved must be true");
    }
    await validateEngineeringParams(method, params, rootRecords, writeMethods);
    signal?.throwIfAborted();
    let request;
    try {
      request = await host.runtime.approvals.request({
        method,
        input: params,
        projectPath: approvalProjectPath(params),
        ...approvalScope(params),
        reason,
        expiresAt: Date.now() + APPROVAL_TTL_MS,
        readOnly: false,
      });
    } catch (error) {
      if (error instanceof TypeError) {
        throw new HttpError(400, "invalid_approval", "Approval input is invalid");
      }
      throw error;
    }
    const decision = await host.runtime.approvals.decide({
      requestId: request.id,
      approved: true,
      actor,
      reason,
      expectedRev: request.rev,
    });
    sendJson(res, 200, { requestId: request.id, decision });
    return;
  }

  if (url.pathname === "/engineering") {
    requireExactKeys(body, new Set(["method", "params"]), "Request body");
    const method = body.method;
    const params = requireRecord(body.params, "params");
    if (typeof method !== "string" || !methods.includes(method)) {
      throw new HttpError(403, "method_forbidden", "Unknown engineering method");
    }
    await validateEngineeringParams(method, params, rootRecords, writeMethods);
    signal?.throwIfAborted();
    try {
      const result = await host.rpc.request(method, params, { signal });
      sendJson(res, 200, { result });
    } catch (error) {
      if (signal?.aborted) {
        throw new HttpError(408, "cancelled", "Request was cancelled");
      }
      const message = error instanceof Error ? error.message : "";
      if (writeMethods.has(method) && /not approved|approval|denied|timed out/i.test(message)) {
        throw new HttpError(403, "approval_required", "An unexpired exact-input approval is required");
      }
      throw new HttpError(502, "engineering_error", "Engineering request failed");
    }
    return;
  }

  requireExactKeys(body, new Set(["projectPath", "path", "sha256"]), "Request body");
  const { projectPath } = body;
  const projectReal = await validateAbsolutePath(projectPath, "projectPath", rootRecords, {
    expectedType: "directory",
  });
  const components = safeRelativeFile(body.path);
  const candidate = path.join(projectReal, ...components);
  let fileReal;
  try {
    fileReal = await realpath(candidate);
  } catch {
    throw new HttpError(404, "not_found", "File not found");
  }
  if (!isWithin(path.resolve(projectReal), path.resolve(fileReal))) {
    throw new HttpError(403, "path_forbidden", "File resolves outside its project");
  }
  const realRelative = path.relative(projectReal, fileReal).split(path.sep).join("/");
  safeRelativeFile(realRelative);
  const content = await readBoundedFile(fileReal, signal);
  const sha256 = createHash("sha256").update(content).digest("hex");
  if (body.sha256 !== undefined) {
    if (typeof body.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(body.sha256)) {
      throw new HttpError(400, "invalid_sha256", "sha256 must be a 64-character hex digest");
    }
    if (sha256 !== body.sha256.toLowerCase()) {
      throw new HttpError(409, "sha256_mismatch", "File SHA-256 does not match");
    }
  }
  sendJson(res, 200, {
    contentBase64: content.toString("base64"),
    mediaType: mediaType(fileReal),
    sha256,
    size: content.length,
  });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: SidecarContext,
  signal: AbortSignal,
  stopping: () => boolean,
): Promise<void> {
  try {
    await routeRequest(req, res, context, signal);
  } catch (error) {
    if (stopping() || res.destroyed || res.writableEnded) return;
    if (error instanceof HttpError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return;
    }
    sendJson(res, 500, { error: "Internal sidecar error", code: "internal_error" });
  }
}

async function main() {
  const root = absoluteEnv("ENGBENCH_ROOT");
  const dataDir = absoluteEnv("ENGBENCH_DATA_DIR");
  const rootsValue = process.env.ENGBENCH_PROJECT_ROOTS;
  if (!rootsValue) throw new Error("ENGBENCH_PROJECT_ROOTS is required");
  const projectRoots = rootsValue.split(path.delimiter).map((entry) => {
    if (!entry || !path.isAbsolute(entry) || entry.includes("\0")) {
      throw new Error("ENGBENCH_PROJECT_ROOTS entries must be nonempty absolute paths");
    }
    return path.resolve(entry);
  });
  const token = process.env.ENGBENCH_MOD_TOKEN;
  if (!token || token.length < 32 || /\s/.test(token)) {
    throw new Error("ENGBENCH_MOD_TOKEN must be a random token of at least 32 characters");
  }
  const portValue = process.env.ENGBENCH_MOD_PORT ?? "0";
  if (!/^\d+$/.test(portValue)) throw new Error("ENGBENCH_MOD_PORT must be an integer");
  const requestedPort = Number(portValue);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error("ENGBENCH_MOD_PORT is outside the valid port range");
  }
  if (!(await directoryExists(root))) throw new Error("ENGBENCH_ROOT must be a directory");
  const rootRecords = await loadRootRecords(projectRoots);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  process.chdir(root);

  const hostModule = await import(
    pathToFileURL(path.join(root, "packages/host/src/engineering.ts")).href
  );
  const protocolModule = await import(
    pathToFileURL(path.join(root, "packages/protocol/src/engineering.ts")).href
  );
  const coreModule = await import(
    pathToFileURL(path.join(root, "packages/core/src/engineering.ts")).href
  );
  const { createEngineeringHost, StdioMcpEngineeringRpc } = hostModule;
  if (
    typeof createEngineeringHost !== "function" ||
    typeof StdioMcpEngineeringRpc !== "function" ||
    !Array.isArray(protocolModule.ENGINEERING_METHODS) ||
    !(coreModule.WRITE_METHODS instanceof Set)
  ) {
    throw new Error("Current engineering source does not expose the required contracts");
  }
  const methods = Object.freeze([...protocolModule.ENGINEERING_METHODS]);
  const writeMethods = new Set<string>(coreModule.WRITE_METHODS);
  if (methods.some((method) => typeof method !== "string")) {
    throw new Error("ENGINEERING_METHODS contains an invalid method");
  }
  if ([...writeMethods].some((method) => !methods.includes(method))) {
    throw new Error("WRITE_METHODS contains a non-public method");
  }

  // Injected transports remain caller-owned, so shutdown closes this one explicitly.
  const transport = new StdioMcpEngineeringRpc({
    cwd: root,
    callTimeoutMs: CALL_TIMEOUT_MS,
  });
  let host;
  try {
    host = createEngineeringHost({
      rpc: transport,
      cwd: root,
      fileRuntime: {
        cwd: root,
        dataDir,
        botLoop: false,
        actor: HOST_ACTOR,
        approvalHandler: (request: { id: string }) => ({
          requestId: request.id,
          approved: false,
          actor: HOST_ACTOR.id,
          reason: "Use native Werk confirmation to approve this exact input.",
        }),
        approvalTimeoutMs: APPROVAL_TTL_MS,
        approvalDefaultTtlMs: APPROVAL_TTL_MS,
      },
    });
  } catch (error) {
    await transport.close().catch(() => undefined);
    throw error;
  }
  if (!host.runtime?.approvals) {
    await host.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
    throw new Error("Engineering file runtime did not initialize approvals");
  }

  const context = {
    token,
    root,
    projectRoots,
    rootRecords,
    methods,
    writeMethods,
    host,
  };
  const active = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  const sockets = new Set<Socket>();
  let isStopping = false;
  const server = http.createServer((req, res) => {
    const controller = new AbortController();
    controllers.add(controller);
    const promise = handleRequest(req, res, context, controller.signal, () => isStopping);
    active.add(promise);
    promise.then(
      () => {
        active.delete(promise);
        controllers.delete(controller);
      },
      () => {
        active.delete(promise);
        controllers.delete(controller);
      },
    );
    req.once("aborted", () => controller.abort());
    res.once("close", () => {
      if (!res.writableEnded) controller.abort();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async () => {
      isStopping = true;
      for (const controller of controllers) controller.abort();
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
      await serverClosed;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...active]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5000);
        }),
      ]);
      clearTimeout(timer);
      const results = await Promise.allSettled([host.close(), transport.close()]);
      if (results.some((result) => result.status === "rejected")) process.exitCode = 1;
    })();
    return shutdownPromise;
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await shutdown();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") {
    await shutdown();
    throw new Error("Sidecar did not acquire a TCP port");
  }
  process.stdout.write(`${JSON.stringify({ type: "ready", port: address.port })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message.split("\n", 1)[0].slice(0, 500) : "Unknown error";
  process.stderr.write(`${JSON.stringify({ type: "error", message })}\n`);
  process.exitCode = 1;
});
