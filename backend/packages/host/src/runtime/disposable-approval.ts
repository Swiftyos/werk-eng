import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  ApprovalHandler,
  ApprovalHandlerDecision,
} from "../approvals/persistent-approval-port";

const DEFAULT_METHODS = [
  "eng_create_project",
  "eng_write_source",
  "eng_build",
  "eng_run",
  "eng_update_node",
  "eng_evaluate_workshop",
  "eng_generate_traveler",
  "eng_ingest_traveler_readings",
] as const;

export interface DisposableTestApprovalOptions {
  /** Existing directory that contains every project eligible for automatic decisions. */
  root: string;
  /** Identity recorded on each automatic decision. */
  actor: string;
  /** Additional non-hardware methods may be allowlisted explicitly. */
  allowMethods?: readonly string[];
}

/**
 * Opt-in unattended approvals for a disposable local E2E root. Hardware and every
 * out-of-scope request fail closed. This is not an engineering review or release gate.
 */
export async function createDisposableTestApprovalHandler(
  options: DisposableTestApprovalOptions,
): Promise<ApprovalHandler> {
  if (!options.actor.trim())
    throw new TypeError("Disposable test approval actor is required");
  const root = await realpath(path.resolve(options.root));
  if (!(await stat(root)).isDirectory())
    throw new TypeError("Disposable approval root must be a directory");
  const allowed = new Set(options.allowMethods ?? DEFAULT_METHODS);
  allowed.delete("eng_execute_hardware");

  return async (request, signal): Promise<ApprovalHandlerDecision> => {
    const deny = (reason: string): ApprovalHandlerDecision => ({
      requestId: request.id,
      approved: false,
      actor: "system",
      reason,
    });
    if (signal.aborted) return deny("Disposable E2E approval was aborted.");
    if (request.method === "eng_execute_hardware") {
      return deny(
        "Hardware actuation is always excluded from disposable E2E auto-approval.",
      );
    }
    if (request.readOnly || !allowed.has(request.method)) {
      return deny("Method is outside the disposable E2E write allowlist.");
    }
    const inputPath = request.input.project_path ?? request.input.projectPath;
    if (
      typeof request.projectPath !== "string" ||
      !request.projectPath ||
      typeof inputPath !== "string" ||
      !inputPath
    ) {
      return deny("Disposable E2E approval requires an explicit project path.");
    }

    try {
      const [requestPath, authorizedInputPath] = await Promise.all([
        canonicalPathAllowMissing(request.projectPath),
        canonicalPathAllowMissing(inputPath),
      ]);
      if (requestPath !== authorizedInputPath) {
        return deny("Approval request and input project paths do not match.");
      }
      const relative = path.relative(root, requestPath);
      if (
        relative === ".." ||
        relative.startsWith(".." + path.sep) ||
        path.isAbsolute(relative)
      ) {
        return deny("Project path is outside the disposable E2E root.");
      }
    } catch {
      return deny(
        "Project path could not be canonicalized for disposable E2E approval.",
      );
    }

    return {
      requestId: request.id,
      approved: true,
      actor: options.actor,
      reason:
        "Disposable E2E test only; exact input recorded automatically; not engineering validation or hardware authorization.",
    };
  };
}

async function canonicalPathAllowMissing(value: string): Promise<string> {
  let current = path.resolve(value);
  const missing: string[] = [];
  while (true) {
    try {
      const existing = await realpath(current);
      return path.resolve(existing, ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error("No existing path ancestor");
    missing.unshift(path.basename(current));
    current = parent;
  }
}
