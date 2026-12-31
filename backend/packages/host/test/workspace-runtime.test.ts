import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { FileDataBackend } from "../src/storage/index.ts";
import {
  FileWorkspaceAdapter,
  WORKSPACE_COLLECTION,
} from "../src/workspaces/index.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync("git", [...args], {
    cwd,
    shell: false,
    encoding: "utf8",
  });
  return result.stdout.trim();
}

async function temporaryDirectory(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(
    path.join(tmpdir(), "engbench-workspace-runtime-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function initializeRepository(root: string): Promise<void> {
  await mkdir(root, { recursive: true });
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "host-tests@example.invalid"]);
  await git(root, ["config", "user.name", "Host Tests"]);
  await writeFile(path.join(root, "tracked.txt"), "initial\n");
  await git(root, ["add", "tracked.txt"]);
  await git(root, ["commit", "-m", "initial"]);
}

test("workspace register/open/list/update persist validated canonical records", async (t) => {
  const directory = await temporaryDirectory(t);
  const dataDir = path.join(directory, "data");
  const ordinary = path.join(directory, "ordinary");
  const engineering = path.join(directory, "engineering");
  const missingSpine = path.join(directory, "missing-spine");
  const previouslyRegistered = path.join(directory, "previously-registered");
  await Promise.all([
    mkdir(ordinary),
    mkdir(engineering),
    mkdir(missingSpine),
    mkdir(previouslyRegistered),
  ]);
  await writeFile(path.join(engineering, "spine.yaml"), "schema_version: 1\n");
  await writeFile(
    path.join(previouslyRegistered, "spine.yaml"),
    "schema_version: 1\n",
  );

  const backend = new FileDataBackend(dataDir);
  const adapter = new FileWorkspaceAdapter({ backend, now: () => 100 });
  await assert.rejects(
    adapter.register({
      name: "Missing",
      root: path.join(directory, "missing"),
    }),
    /ENOENT/,
  );
  await assert.rejects(
    adapter.register({ id: "../unsafe", name: "Unsafe", root: ordinary }),
    /safe characters/,
  );

  const registered = await adapter.register({
    id: "ordinary",
    name: " Ordinary folder ",
    root: ordinary,
    metadata: { purpose: "test" },
  });
  assert.equal(registered.version, 1);
  assert.equal(registered.name, "Ordinary folder");
  assert.equal(registered.root, await realpath(ordinary));
  assert.equal(registered.createdAt, 100);
  assert.equal(registered.updatedAt, 100);
  assert.deepEqual(registered.worktrees, []);

  const updated = await adapter.update({
    id: registered.id,
    name: "Updated folder",
    metadata: { purpose: "updated" },
  });
  assert.equal(updated.name, "Updated folder");
  assert.equal(updated.createdAt, 100);
  assert.ok(updated.updatedAt >= updated.createdAt);
  assert.equal((await adapter.list({ query: "updated" })).length, 1);
  assert.equal((await adapter.list({ query: "no-match" })).length, 0);
  await assert.rejects(
    adapter.register({ name: "Duplicate", root: ordinary }),
    /already registered/,
  );

  const opened = await adapter.open(engineering);
  const openedAgain = await adapter.open(engineering);
  assert.equal(opened.id, openedAgain.id);
  assert.equal(opened.root, await realpath(engineering));
  assert.equal(
    (await adapter.list()).filter((workspace) => workspace.root === opened.root)
      .length,
    1,
  );
  await assert.rejects(adapter.open(missingSpine), /spine.yaml/);
  await assert.rejects(
    adapter.update({ id: opened.id, root: ordinary }),
    /spine.yaml/,
  );
  const existingFolder = await adapter.register({
    id: "existing",
    name: "Existing",
    root: previouslyRegistered,
  });
  await adapter.open(previouslyRegistered);
  await assert.rejects(
    adapter.update({ id: existingFolder.id, root: missingSpine }),
    /spine.yaml/,
    "open() must preserve the engineering invariant for an existing registration",
  );

  const raw = await backend.load<Record<string, unknown>>(WORKSPACE_COLLECTION);
  assert.ok(
    raw.every(
      (record) => record.version === 1 && typeof record.rev === "number",
    ),
  );
  await backend.flush();

  // A new backend instance observes the file-backed records, not adapter memory.
  const reloadedBackend = new FileDataBackend(dataDir);
  const reloaded = new FileWorkspaceAdapter({ backend: reloadedBackend });
  assert.equal((await reloaded.list()).length, 3);
  assert.equal((await reloaded.list({ limit: 1 })).length, 1);
  await reloadedBackend.close();
  await backend.close();
});

test("real git worktrees enforce path safety and exact-path removal approval", async (t) => {
  const directory = await temporaryDirectory(t);
  const repository = path.join(directory, "repo");
  const worktreeRoot = path.join(directory, "worktrees");
  await initializeRepository(repository);
  await mkdir(worktreeRoot);
  const canonicalWorktreeRoot = await realpath(worktreeRoot);
  const backend = new FileDataBackend(path.join(directory, "data"));
  let allowRemoval = false;
  const approvals: string[] = [];
  const adapter = new FileWorkspaceAdapter({
    backend,
    worktreeRoot: canonicalWorktreeRoot,
    approveWorktreeRemoval: (request) => {
      approvals.push(request.path);
      return allowRemoval;
    },
  });
  const workspace = await adapter.register({
    id: "ws",
    name: "Repository",
    root: repository,
    repository: { id: "repo", root: repository },
  });
  const target = path.join(canonicalWorktreeRoot, "feature");
  const worktree = await adapter.createWorktree({
    workspaceId: workspace.id,
    repositoryId: "repo",
    name: "feature",
    path: target,
    branch: "feature/runtime",
    baseBranch: "main",
  });
  assert.equal(worktree.version, 1);
  assert.equal(worktree.path, target);
  assert.match(worktree.baseCommit ?? "", /^[0-9a-f]{40}$/);
  assert.equal(
    await git(worktree.path, ["branch", "--show-current"]),
    "feature/runtime",
  );
  assert.equal(
    await readFile(path.join(worktree.path, "tracked.txt"), "utf8"),
    "initial\n",
  );
  assert.equal((await adapter.list())[0]?.worktrees?.length, 1);

  await assert.rejects(
    adapter.createWorktree({
      workspaceId: workspace.id,
      repositoryId: "repo",
      path: target,
      branch: "feature/existing-path",
    }),
    /already exists/,
  );
  const outside = path.join(directory, "outside");
  await assert.rejects(
    adapter.createWorktree({
      workspaceId: workspace.id,
      repositoryId: "repo",
      path: outside,
      branch: "feature/outside",
    }),
    /configured worktree root/,
  );
  await assert.rejects(stat(outside), /ENOENT/);
  await assert.rejects(
    adapter.createWorktree({
      workspaceId: workspace.id,
      repositoryId: "repo",
      path: path.join(canonicalWorktreeRoot, "unsafe"),
      branch: "--help",
    }),
    /cannot start with/,
  );

  await assert.rejects(
    adapter.removeWorktree({
      workspaceId: workspace.id,
      worktreeId: worktree.id,
      removeFiles: "yes" as unknown as boolean,
    }),
    /removeFiles must be a boolean/,
  );
  await assert.rejects(
    adapter.removeWorktree({
      workspaceId: workspace.id,
      worktreeId: worktree.id,
      removeFiles: true,
    }),
    /denied/,
  );
  assert.equal((await stat(worktree.path)).isDirectory(), true);
  assert.equal((await adapter.list())[0]?.worktrees?.length, 1);

  allowRemoval = true;
  await adapter.removeWorktree({
    workspaceId: workspace.id,
    worktreeId: worktree.id,
    removeFiles: true,
  });
  assert.deepEqual(approvals, [worktree.path, worktree.path]);
  await assert.rejects(stat(worktree.path), /ENOENT/);
  assert.equal((await adapter.list())[0]?.worktrees?.length, 0);

  const metadataOnlyPath = path.join(canonicalWorktreeRoot, "metadata-only");
  const metadataOnly = await adapter.createWorktree({
    workspaceId: workspace.id,
    repositoryId: "repo",
    path: metadataOnlyPath,
    branch: "feature/metadata-only",
  });
  const approvalCount = approvals.length;
  await adapter.removeWorktree({
    workspaceId: workspace.id,
    worktreeId: metadataOnly.id,
    removeFiles: false,
  });
  assert.equal(
    approvals.length,
    approvalCount,
    "metadata-only removal must not request file approval",
  );
  assert.equal((await stat(metadataOnlyPath)).isDirectory(), true);
  assert.equal((await adapter.list())[0]?.worktrees?.length, 0);
  await backend.close();
});

test("worktree file removal fails closed without an approval callback", async (t) => {
  const directory = await temporaryDirectory(t);
  const repository = path.join(directory, "repo");
  const worktrees = path.join(directory, "worktrees");
  await initializeRepository(repository);
  await mkdir(worktrees);
  const backend = new FileDataBackend(path.join(directory, "data"));
  const adapter = new FileWorkspaceAdapter({
    backend,
    worktreeRoot: worktrees,
  });
  const workspace = await adapter.register({
    id: "ws",
    name: "Repository",
    root: repository,
    repository: { id: "repo", root: await realpath(repository) },
  });
  const worktree = await adapter.createWorktree({
    workspaceId: workspace.id,
    repositoryId: "repo",
    path: path.join(await realpath(worktrees), "locked"),
    branch: "feature/locked",
  });
  const withoutApproval = new FileWorkspaceAdapter({
    backend,
    worktreeRoot: worktrees,
  });
  await assert.rejects(
    withoutApproval.removeWorktree({
      workspaceId: workspace.id,
      worktreeId: worktree.id,
      removeFiles: true,
    }),
    /no approval callback/,
  );
  assert.equal((await stat(worktree.path)).isDirectory(), true);
  await backend.close();
});
