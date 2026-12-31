import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  WorkspaceListInput,
  WorkspacePort,
  WorkspaceRegisterInput,
  WorkspaceUpdateInput,
  WorktreeCreateInput,
  WorktreeRemoveInput,
} from "@engbench/core";
import {
  HOST_PROTOCOL_VERSION,
  type RepositoryRef,
  type WorktreeRef,
  type WorkspaceInfo,
} from "@engbench/protocol";
import {
  RevConflict,
  StaleWriterError,
  type DataBackend,
} from "../storage/index";

export const WORKSPACE_COLLECTION = "workspaces";
export const WORKTREE_COLLECTION = "worktrees";

interface StoredWorkspace extends Omit<WorkspaceInfo, "worktrees"> {
  rev: number;
  /** Opening an engineering project makes spine.yaml invariant on later root updates. */
  engineering?: boolean;
}

interface StoredWorktree extends WorktreeRef {
  rev: number;
}

export interface WorktreeRemovalApproval {
  workspace: WorkspaceInfo;
  worktree: WorktreeRef;
  /** The exact canonical path that will be passed to git worktree remove. */
  path: string;
}

export interface FileWorkspaceAdapterOptions {
  /** Shared with other host adapters; the adapter does not close it unless closeBackend is true. */
  backend: DataBackend;
  /** Only an explicit true authorizes removal of this exact canonical worktree path. */
  approveWorktreeRemoval?: (
    request: WorktreeRemovalApproval,
  ) => boolean | Promise<boolean>;
  /** Base directory for resolving relative workspace, project, and worktree paths. Defaults to process.cwd(). */
  cwd?: string;
  /** Optional confinement root for every newly created worktree. */
  worktreeRoot?: string;
  /** Primarily useful for deterministic tests. */
  now?: () => number;
  /** Close the shared backend from close(); defaults to false. */
  closeBackend?: boolean;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertId(value: string, label: string): void {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new TypeError(
      `${label} must be 1-128 safe characters (letters, digits, ., _, -).`,
    );
  }
}

function assertName(value: string, label = "name"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function assertMetadata(value: Record<string, unknown> | undefined): void {
  if (
    value !== undefined &&
    (!value || typeof value !== "object" || Array.isArray(value))
  ) {
    throw new TypeError("metadata must be an object.");
  }
}

function assertLimit(value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new RangeError("limit must be a non-negative integer.");
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(".." + path.sep) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

function conflict(error: unknown): boolean {
  return (
    error instanceof RevConflict ||
    error instanceof StaleWriterError ||
    (error instanceof Error &&
      (error.name === "RevConflict" || error.name === "StaleWriterError"))
  );
}

function resolveInputPath(value: string, cwd?: string): string {
  return cwd ? path.resolve(cwd, value) : path.resolve(value);
}

async function existingDirectory(
  value: string,
  label: string,
  cwd?: string,
): Promise<string> {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new TypeError(`${label} must be a non-empty path without NUL bytes.`);
  }
  const resolved = await realpath(resolveInputPath(value, cwd));
  const info = await stat(resolved);
  if (!info.isDirectory())
    throw new Error(`${label} is not a directory: ${resolved}`);
  return resolved;
}

async function pathExists(value: string): Promise<boolean> {
  try {
    await lstat(value);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function newWorktreePath(value: string, cwd?: string): Promise<string> {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new TypeError(
      "Worktree path must be a non-empty path without NUL bytes.",
    );
  }
  const absolute = resolveInputPath(value, cwd);
  const parent = await existingDirectory(
    path.dirname(absolute),
    "Worktree parent",
    cwd,
  );
  const candidate = path.join(parent, path.basename(absolute));
  if (await pathExists(candidate))
    throw new Error("Worktree path already exists: " + candidate);
  return candidate;
}

async function git(args: readonly string[], cwd?: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      "git",
      [...args],
      { cwd, shell: false, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          reject(
            new Error(`git ${args.join(" ")} failed: ${detail}`, {
              cause: error,
            }),
          );
        } else {
          resolve(stdout.trim());
        }
      },
    );
  });
}

async function validateBranch(
  branch: string,
  label: string,
  cwd?: string,
): Promise<void> {
  if (
    typeof branch !== "string" ||
    !branch ||
    branch.startsWith("-") ||
    branch.includes("\0")
  ) {
    throw new TypeError(
      `${label} must be a valid branch name and cannot start with '-'.`,
    );
  }
  await git(["check-ref-format", "--branch", branch], cwd);
}

function publicWorkspace(
  stored: StoredWorkspace,
  worktrees: readonly StoredWorktree[],
): WorkspaceInfo {
  const { rev: _rev, engineering: _engineering, ...record } = stored;
  void _rev;
  void _engineering;
  return {
    ...structuredClone(record),
    worktrees: worktrees
      .filter((worktree) => worktree.workspaceId === stored.id)
      .map((worktree) => {
        const { rev: _worktreeRev, ...ref } = worktree;
        void _worktreeRev;
        return structuredClone(ref);
      }),
  };
}

function publicWorktree(stored: StoredWorktree): WorktreeRef {
  const { rev: _rev, ...ref } = stored;
  void _rev;
  return structuredClone(ref);
}

/** File-backed workspace metadata and real git worktrees, with no product-specific policy. */
export class FileWorkspaceAdapter implements WorkspacePort {
  private readonly backend: DataBackend;
  private readonly approveWorktreeRemoval: FileWorkspaceAdapterOptions["approveWorktreeRemoval"];
  private readonly cwd: string | undefined;
  private readonly worktreeRoot: string | undefined;
  private readonly now: () => number;
  private readonly closeBackend: boolean;
  private tail: Promise<void> = Promise.resolve();

  constructor(options: FileWorkspaceAdapterOptions) {
    if (!options?.backend)
      throw new TypeError("FileWorkspaceAdapter requires a DataBackend.");
    this.backend = options.backend;
    this.approveWorktreeRemoval = options.approveWorktreeRemoval;
    this.cwd = options.cwd;
    this.worktreeRoot = options.worktreeRoot;
    this.now = options.now ?? Date.now;
    this.closeBackend = options.closeBackend ?? false;
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async storedWorkspaces(): Promise<StoredWorkspace[]> {
    return this.backend.load<StoredWorkspace>(WORKSPACE_COLLECTION);
  }

  private async storedWorktrees(): Promise<StoredWorktree[]> {
    return this.backend.load<StoredWorktree>(WORKTREE_COLLECTION);
  }

  private async requiredWorkspace(id: string): Promise<StoredWorkspace> {
    assertId(id, "workspaceId");
    const workspace = (await this.storedWorkspaces()).find(
      (candidate) => candidate.id === id,
    );
    if (!workspace) throw new Error("Workspace not found: " + id);
    return workspace;
  }

  private validateRepository(
    repository: RepositoryRef | null | undefined,
    root: string,
  ): RepositoryRef | null {
    if (repository === undefined || repository === null) return null;
    assertId(repository.id, "repositoryId");
    if (typeof repository.root !== "string" || !repository.root) {
      throw new TypeError("repository.root must be a non-empty path.");
    }
    // The caller canonicalizes the root before constructing the public record.
    if (!isWithin(repository.root, root)) {
      throw new Error(
        "Workspace root must be the repository root or one of its descendants.",
      );
    }
    if (
      repository.remote !== undefined &&
      repository.remote !== null &&
      typeof repository.remote !== "string"
    ) {
      throw new TypeError("repository.remote must be a string or null.");
    }
    if (
      repository.defaultBranch !== undefined &&
      repository.defaultBranch !== null
    ) {
      if (
        typeof repository.defaultBranch !== "string" ||
        !repository.defaultBranch ||
        repository.defaultBranch.startsWith("-")
      ) {
        throw new TypeError(
          "repository.defaultBranch must be a valid branch name or null.",
        );
      }
    }
    return structuredClone(repository);
  }

  async list(input: WorkspaceListInput = {}): Promise<WorkspaceInfo[]> {
    assertLimit(input.limit);
    const [workspaces, worktrees] = await Promise.all([
      this.storedWorkspaces(),
      this.storedWorktrees(),
    ]);
    const query = input.query?.trim().toLocaleLowerCase();
    return workspaces
      .filter(
        (workspace) =>
          !query ||
          [workspace.id, workspace.name, workspace.root].some((value) =>
            value.toLocaleLowerCase().includes(query),
          ),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .slice(0, input.limit)
      .map((workspace) => publicWorkspace(workspace, worktrees));
  }

  async open(projectPath: string): Promise<WorkspaceInfo> {
    return this.serialized(async () => {
      const root = await existingDirectory(
        projectPath,
        "Project path",
        this.cwd,
      );
      const spine = await stat(path.join(root, "spine.yaml")).catch((error) => {
        throw new Error(
          "Engineering project must contain spine.yaml: " + root,
          { cause: error },
        );
      });
      if (!spine.isFile())
        throw new Error(
          "Engineering project spine.yaml is not a file: " + root,
        );

      const workspaces = await this.storedWorkspaces();
      const existing = workspaces.find((workspace) => workspace.root === root);
      if (existing) {
        for (let attempt = 0; attempt < 8; attempt++) {
          const current = (await this.storedWorkspaces()).find(
            (workspace) => workspace.id === existing.id,
          );
          if (!current)
            throw new Error(
              "Workspace disappeared while opening: " + existing.id,
            );
          const worktrees = await this.storedWorktrees();
          if (current.engineering) return publicWorkspace(current, worktrees);
          const next: StoredWorkspace = {
            ...current,
            engineering: true,
            updatedAt: Math.max(this.now(), current.updatedAt),
            rev: current.rev + 1,
          };
          try {
            await this.backend.write({
              [WORKSPACE_COLLECTION]: {
                put: [next],
                expectedRev: { [current.id]: current.rev },
              },
            });
            return publicWorkspace(next, worktrees);
          } catch (error) {
            if (!conflict(error) || attempt === 7) throw error;
          }
        }
      }

      const id =
        "ws-" + createHash("sha256").update(root).digest("hex").slice(0, 24);
      const timestamp = this.now();
      const repository = await this.detectRepository(root);
      const stored: StoredWorkspace = {
        version: HOST_PROTOCOL_VERSION,
        id,
        name: path.basename(root),
        root,
        repository,
        createdAt: timestamp,
        updatedAt: timestamp,
        rev: 1,
        engineering: true,
      };
      // A deterministic id makes concurrent open() calls converge on one root record.
      await this.backend.write({ [WORKSPACE_COLLECTION]: { put: [stored] } });
      return publicWorkspace(stored, []);
    });
  }

  async register(input: WorkspaceRegisterInput): Promise<WorkspaceInfo> {
    return this.serialized(async () => {
      const name = assertName(input.name, "Workspace name");
      const root = await existingDirectory(
        input.root,
        "Workspace root",
        this.cwd,
      );
      const workspaces = await this.storedWorkspaces();
      if (workspaces.some((workspace) => workspace.root === root)) {
        throw new Error("Workspace is already registered for root: " + root);
      }
      const id = input.id ?? randomUUID();
      assertId(id, "Workspace id");
      if (workspaces.some((workspace) => workspace.id === id))
        throw new Error("Workspace id already exists: " + id);
      const repositoryInput =
        input.repository === undefined ? null : input.repository;
      const repository = repositoryInput
        ? await this.canonicalRepository(repositoryInput, root)
        : null;
      assertMetadata(input.metadata);
      const timestamp = this.now();
      const stored: StoredWorkspace = {
        version: HOST_PROTOCOL_VERSION,
        id,
        name,
        root,
        repository,
        ...(input.metadata !== undefined && {
          metadata: structuredClone(input.metadata),
        }),
        createdAt: timestamp,
        updatedAt: timestamp,
        rev: 1,
      };
      await this.backend.write({ [WORKSPACE_COLLECTION]: { put: [stored] } });
      return publicWorkspace(stored, []);
    });
  }

  async update(input: WorkspaceUpdateInput): Promise<WorkspaceInfo> {
    return this.serialized(async () => {
      assertId(input.id, "workspaceId");
      for (let attempt = 0; attempt < 8; attempt++) {
        const current = await this.requiredWorkspace(input.id);
        const worktrees = await this.storedWorktrees();
        const root =
          input.root === undefined
            ? current.root
            : await existingDirectory(input.root, "Workspace root", this.cwd);
        if (current.engineering && input.root !== undefined) {
          const spine = await stat(path.join(root, "spine.yaml")).catch(
            () => null,
          );
          if (!spine?.isFile())
            throw new Error(
              "Engineering workspace root must contain spine.yaml.",
            );
        }
        const repository =
          input.repository === undefined
            ? current.repository
              ? await this.canonicalRepository(current.repository, root)
              : null
            : input.repository === null
              ? null
              : await this.canonicalRepository(input.repository, root);
        if (
          worktrees.some((worktree) => worktree.workspaceId === current.id) &&
          (root !== current.root || repository?.id !== current.repository?.id)
        ) {
          throw new Error(
            "Cannot move a workspace or change its repository while worktrees are registered.",
          );
        }
        const name =
          input.name === undefined
            ? current.name
            : assertName(input.name, "Workspace name");
        assertMetadata(input.metadata);
        const next: StoredWorkspace = {
          ...structuredClone(current),
          name,
          root,
          repository,
          ...(input.metadata !== undefined && {
            metadata: structuredClone(input.metadata),
          }),
          updatedAt: this.now(),
          rev: current.rev + 1,
        };
        try {
          await this.backend.write({
            [WORKSPACE_COLLECTION]: {
              put: [next],
              expectedRev: { [current.id]: current.rev },
            },
          });
          return publicWorkspace(next, worktrees);
        } catch (error) {
          if (!conflict(error) || attempt === 7) throw error;
        }
      }
      throw new Error("Workspace update retry exhausted.");
    });
  }

  async createWorktree(input: WorktreeCreateInput): Promise<WorktreeRef> {
    return this.serialized(async () => {
      const workspace = await this.requiredWorkspace(input.workspaceId);
      assertId(input.repositoryId, "repositoryId");
      const repository = workspace.repository;
      if (!repository || repository.id !== input.repositoryId) {
        throw new Error(
          "Workspace repository not found: " + input.repositoryId,
        );
      }
      const repositoryRoot = await existingDirectory(
        repository.root,
        "Repository root",
      );
      if (repositoryRoot !== repository.root) {
        throw new Error(
          "Repository root is not canonical; update the workspace before creating a worktree.",
        );
      }
      const detectedRoot = await existingDirectory(
        await git(["rev-parse", "--show-toplevel"], repositoryRoot),
        "Git worktree root",
      );
      if (detectedRoot !== repositoryRoot)
        throw new Error("Repository root does not match its git worktree.");

      await validateBranch(input.branch, "branch", repositoryRoot);
      if (input.baseBranch != null)
        await validateBranch(input.baseBranch, "baseBranch", repositoryRoot);
      if (input.baseBranch != null && input.baseCommit != null) {
        throw new TypeError("Specify baseBranch or baseCommit, not both.");
      }
      let baseCommit: string;
      if (input.baseCommit != null) {
        if (
          typeof input.baseCommit !== "string" ||
          !/^[0-9a-fA-F]{4,64}$/.test(input.baseCommit)
        ) {
          throw new TypeError("baseCommit must be a hexadecimal commit id.");
        }
        baseCommit = await git(
          ["rev-parse", "--verify", input.baseCommit + "^{commit}"],
          repositoryRoot,
        );
      } else {
        const base = input.baseBranch ?? "HEAD";
        baseCommit = await git(
          ["rev-parse", "--verify", base + "^{commit}"],
          repositoryRoot,
        );
      }
      if (!/^[0-9a-fA-F]{40,64}$/.test(baseCommit))
        throw new Error("git returned an invalid base commit.");

      const branchName =
        input.name ?? input.branch.replace(/[^A-Za-z0-9._-]/g, "-");
      assertId(branchName, "Worktree name");
      if (branchName === "." || branchName === "..")
        throw new TypeError("Invalid worktree name.");
      const target =
        input.path === undefined
          ? await this.defaultWorktreePath(workspace, branchName)
          : await this.confinedWorktreePath(input.path, repositoryRoot);
      if (
        isWithin(repositoryRoot, target) ||
        isWithin(target, repositoryRoot)
      ) {
        throw new Error(
          "Worktree path must not contain or be contained by the repository root.",
        );
      }

      // No shell is involved: every user-controlled value is one argv element.
      await git(
        ["worktree", "add", "-b", input.branch, "--", target, baseCommit],
        repositoryRoot,
      );
      const timestamp = this.now();
      const stored: StoredWorktree = {
        version: HOST_PROTOCOL_VERSION,
        id: randomUUID(),
        workspaceId: workspace.id,
        repositoryId: repository.id,
        name: branchName,
        path: target,
        branch: input.branch,
        baseBranch: input.baseBranch ?? null,
        baseCommit,
        createdAt: timestamp,
        rev: 1,
      };
      await this.persistCreatedWorktree(workspace.id, stored);
      return publicWorktree(stored);
    });
  }

  async removeWorktree(input: WorktreeRemoveInput): Promise<void> {
    return this.serialized(async () => {
      if (
        input.removeFiles !== undefined &&
        typeof input.removeFiles !== "boolean"
      ) {
        throw new TypeError("removeFiles must be a boolean.");
      }
      const workspace = await this.requiredWorkspace(input.workspaceId);
      assertId(input.worktreeId, "worktreeId");
      const worktrees = await this.storedWorktrees();
      const worktree = worktrees.find(
        (candidate) =>
          candidate.id === input.worktreeId &&
          candidate.workspaceId === workspace.id,
      );
      if (!worktree) throw new Error("Worktree not found: " + input.worktreeId);

      if (input.removeFiles === true) {
        if (!this.approveWorktreeRemoval) {
          throw new Error(
            "Worktree file removal was not approved: no approval callback is configured.",
          );
        }
        const canonicalPath = await this.removalPath(worktree.path);
        if (canonicalPath !== worktree.path) {
          throw new Error(
            "Worktree path changed or contains a symlink; refusing removal.",
          );
        }
        const approved = await this.approveWorktreeRemoval({
          workspace: publicWorkspace(workspace, worktrees),
          worktree: publicWorktree(worktree),
          path: canonicalPath,
        });
        if (approved !== true)
          throw new Error(
            "Worktree file removal was denied for: " + canonicalPath,
          );
        const repositoryRoot = workspace.repository?.root;
        if (!repositoryRoot)
          throw new Error(
            "Workspace repository is unavailable; refusing worktree removal.",
          );
        await git(["worktree", "remove", "--", canonicalPath], repositoryRoot);
      }

      await this.persistRemovedWorktree(workspace.id, worktree);
    });
  }

  async flush(): Promise<void> {
    await this.backend.flush();
  }

  async close(): Promise<void> {
    await this.backend.flush();
    if (this.closeBackend) await this.backend.close?.();
  }

  private async canonicalRepository(
    repository: RepositoryRef,
    workspaceRoot: string,
  ): Promise<RepositoryRef> {
    const root = await existingDirectory(
      repository.root,
      "Repository root",
      this.cwd,
    );
    return this.validateRepository({ ...repository, root }, workspaceRoot)!;
  }

  private async detectRepository(root: string): Promise<RepositoryRef | null> {
    try {
      const detected = await existingDirectory(
        await git(["rev-parse", "--show-toplevel"], root),
        "Repository root",
      );
      if (!isWithin(detected, root)) return null;
      return {
        id:
          "repo-" +
          createHash("sha256").update(detected).digest("hex").slice(0, 24),
        root: detected,
      };
    } catch {
      return null;
    }
  }

  private async confinedWorktreePath(
    inputPath: string,
    repositoryRoot: string,
  ): Promise<string> {
    const target = await newWorktreePath(inputPath, this.cwd);
    if (this.worktreeRoot !== undefined) {
      const root = await existingDirectory(
        this.worktreeRoot,
        "Configured worktree root",
        this.cwd,
      );
      if (!isWithin(root, target) || root === target) {
        throw new Error(
          "Worktree path escapes the configured worktree root: " + root,
        );
      }
    }
    if (isWithin(repositoryRoot, target) || isWithin(target, repositoryRoot)) {
      throw new Error("Worktree path overlaps the repository root.");
    }
    return target;
  }

  private async defaultWorktreePath(
    workspace: StoredWorkspace,
    name: string,
  ): Promise<string> {
    const root = this.worktreeRoot
      ? resolveInputPath(this.worktreeRoot, this.cwd)
      : path.join(tmpdir(), "engbench-worktrees", workspace.id);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const canonicalRoot = await existingDirectory(
      root,
      "Worktree root",
      this.cwd,
    );
    const target = await newWorktreePath(
      path.join(canonicalRoot, name),
      this.cwd,
    );
    if (this.worktreeRoot !== undefined && !isWithin(canonicalRoot, target)) {
      throw new Error("Worktree path escapes the configured worktree root.");
    }
    return target;
  }

  private async removalPath(value: string): Promise<string> {
    const absolute = resolveInputPath(value, this.cwd);
    const parent = await existingDirectory(
      path.dirname(absolute),
      "Worktree parent",
      this.cwd,
    );
    const candidate = path.join(parent, path.basename(absolute));
    const resolved = await realpath(candidate);
    const info = await stat(resolved);
    if (!info.isDirectory())
      throw new Error("Worktree path is not a directory: " + candidate);
    return resolved;
  }

  private async persistCreatedWorktree(
    workspaceId: string,
    worktree: StoredWorktree,
  ): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const workspace = await this.requiredWorkspace(workspaceId);
      const worktrees = await this.storedWorktrees();
      if (
        worktrees.some(
          (candidate) =>
            candidate.path === worktree.path ||
            (candidate.branch === worktree.branch &&
              candidate.workspaceId === workspaceId),
        )
      ) {
        throw new Error(
          "A worktree with the same path or branch is already registered.",
        );
      }
      const nextWorkspace: StoredWorkspace = {
        ...workspace,
        updatedAt: this.now(),
        rev: workspace.rev + 1,
      };
      try {
        await this.backend.write({
          [WORKTREE_COLLECTION]: { put: [worktree] },
          [WORKSPACE_COLLECTION]: {
            put: [nextWorkspace],
            expectedRev: { [workspace.id]: workspace.rev },
          },
        });
        return;
      } catch (error) {
        if (!conflict(error) || attempt === 7) throw error;
      }
    }
  }

  private async persistRemovedWorktree(
    workspaceId: string,
    worktree: StoredWorktree,
  ): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const workspace = await this.requiredWorkspace(workspaceId);
      const current = (await this.storedWorktrees()).find(
        (candidate) => candidate.id === worktree.id,
      );
      if (!current) return;
      if (current.path !== worktree.path)
        throw new Error("Worktree path changed; refusing metadata removal.");
      const nextWorkspace: StoredWorkspace = {
        ...workspace,
        updatedAt: this.now(),
        rev: workspace.rev + 1,
      };
      try {
        await this.backend.write({
          [WORKTREE_COLLECTION]: {
            delete: [current.id],
            expectedRev: { [current.id]: current.rev },
          },
          [WORKSPACE_COLLECTION]: {
            put: [nextWorkspace],
            expectedRev: { [workspace.id]: workspace.rev },
          },
        });
        return;
      } catch (error) {
        if (!conflict(error) || attempt === 7) throw error;
      }
    }
  }
}

/** Port-oriented alias for composition code. */
export { FileWorkspaceAdapter as FileWorkspacePort };
