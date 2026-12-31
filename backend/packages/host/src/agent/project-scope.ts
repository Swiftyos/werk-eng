import { realpath } from "node:fs/promises";
import path from "node:path";
import type { WorkspacePort } from "@engbench/core";
import type { ThreadInfo, WorkspaceInfo } from "@engbench/protocol";

export type AgentWorkspacePort = Pick<WorkspacePort, "open"> &
  Partial<Pick<WorkspacePort, "list">>;

export interface AgentProjectScope {
  workspaceId?: string;
  projectPath?: string;
}

interface ResolveProjectScopeInput {
  thread?: ThreadInfo;
  workspaceId?: string;
  projectPath?: string;
  workspaces?: AgentWorkspacePort;
  cwd?: string;
}

/**
 * Resolve engineering scope from host-owned thread/workspace records. Model tool
 * arguments never participate here. FileWorkspaceAdapter roots are canonical;
 * caller paths are realpath-resolved whenever a workspace port is configured.
 */
export async function resolveAgentProjectScope(
  input: ResolveProjectScopeInput,
): Promise<AgentProjectScope> {
  if (
    input.thread &&
    input.workspaceId &&
    input.thread.workspaceId !== input.workspaceId
  ) {
    throw new Error(
      "Agent run workspaceId does not match the thread workspace.",
    );
  }

  let workspaceId = input.workspaceId ?? input.thread?.workspaceId;
  const metadataPath = metadataProjectPath(input.thread?.metadata);
  const requestedPath = input.projectPath ?? metadataPath;
  let workspace: WorkspaceInfo | undefined;

  if (workspaceId && input.workspaces?.list) {
    workspace = (await input.workspaces.list()).find(
      (candidate) => candidate.id === workspaceId,
    );
    if (!workspace)
      throw new Error("Workspace not found for agent run: " + workspaceId);
  } else if (input.workspaces && requestedPath) {
    workspace = await input.workspaces.open(requestedPath);
    if (workspaceId && workspace.id !== workspaceId) {
      throw new Error(
        "Project path belongs to a different workspace than the agent thread.",
      );
    }
    workspaceId ??= workspace.id;
  }

  const canonical = async (value: string): Promise<string> => {
    const resolved = input.cwd
      ? path.resolve(input.cwd, value)
      : path.resolve(value);
    return input.workspaces ? realpath(resolved) : resolved;
  };

  if (!workspace) {
    const projectPath =
      requestedPath === undefined ? undefined : await canonical(requestedPath);
    if (
      input.thread &&
      !input.thread.worktreeId &&
      input.projectPath &&
      metadataPath &&
      projectPath !== (await canonical(metadataPath))
    ) {
      throw new Error(
        "Agent run projectPath does not match the thread project scope.",
      );
    }
    return {
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(projectPath !== undefined ? { projectPath } : {}),
    };
  }

  workspaceId = workspace.id;
  const workspaceRoot = await canonical(workspace.root);
  if (!input.thread?.worktreeId) {
    if (requestedPath === undefined)
      return { workspaceId, projectPath: workspaceRoot };
    const projectPath = await canonical(requestedPath);
    if (
      input.projectPath &&
      metadataPath &&
      projectPath !== (await canonical(metadataPath))
    ) {
      throw new Error(
        "Agent run projectPath does not match the thread project scope.",
      );
    }
    if (!isWithin(workspaceRoot, projectPath)) {
      throw new Error("Agent run projectPath is outside the thread workspace.");
    }
    return { workspaceId, projectPath };
  }

  const worktree = workspace.worktrees?.find(
    (candidate) => candidate.id === input.thread!.worktreeId,
  );
  if (!worktree)
    throw new Error("Thread worktree is not registered in its workspace.");
  const worktreeRoot = await canonical(worktree.path);
  if (requestedPath === undefined)
    return { workspaceId, projectPath: worktreeRoot };

  const requested = await canonical(requestedPath);
  if (input.projectPath && metadataPath) {
    const metadataCanonical = await canonical(metadataPath);
    const expected = isWithin(worktreeRoot, metadataCanonical)
      ? metadataCanonical
      : isWithin(workspaceRoot, metadataCanonical)
        ? path.join(
            worktreeRoot,
            path.relative(workspaceRoot, metadataCanonical),
          )
        : metadataCanonical;
    if (requested !== expected) {
      throw new Error(
        "Agent run projectPath does not match the thread worktree project scope.",
      );
    }
  }
  let projectPath: string;
  if (isWithin(worktreeRoot, requested)) {
    projectPath = requested;
  } else if (isWithin(workspaceRoot, requested)) {
    projectPath = path.join(
      worktreeRoot,
      path.relative(workspaceRoot, requested),
    );
  } else {
    throw new Error(
      "Agent run projectPath is outside the thread workspace and worktree.",
    );
  }
  return { workspaceId, projectPath: await canonical(projectPath) };
}

function metadataProjectPath(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  return typeof metadata?.projectPath === "string" && metadata.projectPath
    ? metadata.projectPath
    : undefined;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(".." + path.sep) &&
      !path.isAbsolute(relative))
  );
}
