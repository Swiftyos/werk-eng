import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  truncate,
} from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

type FlockFlag = "ex" | "exnb" | "sh" | "shnb" | "un";
type Flock = (
  fd: number,
  flags: FlockFlag,
  callback: (error: NodeJS.ErrnoException | null) => void,
) => void;
interface FsExtModule {
  flock?: Flock;
}

let flockImplementation: Flock | undefined;
let fsExtLoadError: unknown;
try {
  const fsExt = createRequire(import.meta.url)("fs-ext") as FsExtModule;
  if (typeof fsExt.flock !== "function")
    throw new TypeError("fs-ext does not export flock().");
  flockImplementation = fsExt.flock;
} catch (error) {
  // Defer the error until a lock is requested so memory-only users can still load the module.
  fsExtLoadError = error;
}

const pathQueues = new Map<string, Promise<unknown>>();

export class FileLockError extends Error {
  constructor(
    readonly lockPath: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`Could not lock ${lockPath}: ${message}`, options);
    this.name = "FileLockError";
  }
}

export class FileLockContentionError extends FileLockError {
  constructor(lockPath: string, options?: ErrorOptions) {
    super(
      lockPath,
      "another process holds the lock (nonblocking acquisition).",
      options,
    );
    this.name = "FileLockContentionError";
  }
}

function flockFd(fd: number, flags: "ex" | "exnb" | "un"): Promise<void> {
  if (!flockImplementation) {
    return Promise.reject(
      new Error("fs-ext flock is unavailable.", { cause: fsExtLoadError }),
    );
  }
  return new Promise((resolve, reject) => {
    try {
      flockImplementation!(fd, flags, (error) =>
        error ? reject(error) : resolve(),
      );
    } catch (error) {
      reject(error);
    }
  });
}

const EXCL_LOCK_INITIAL_DELAY_MS = 5;
const EXCL_LOCK_MAX_DELAY_MS = 50;
const EXCL_LOCK_EMPTY_STALE_MS = 1_000;

interface ExclusiveLockOwner {
  pid: number;
  token: string;
  acquiredAt: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function parseExclusiveLockOwner(raw: string): ExclusiveLockOwner | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ExclusiveLockOwner>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.acquiredAt === "number"
    ) {
      return {
        pid: parsed.pid,
        token: parsed.token,
        acquiredAt: parsed.acquiredAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cross-process OS-backed lock using atomic O_CREAT | O_EXCL | O_NOFOLLOW lockfile
 * creation and live-PID stale-lock recovery. Used when native fs-ext flock is
 * unavailable (for example, under Electron where Node-ABI native addons cannot dlopen).
 */
export async function acquireExclusiveLockFile(
  filePath: string,
  options: { nonBlocking?: boolean } = {},
): Promise<() => Promise<void>> {
  const lockPath = `${filePath}.excl.lock`;
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  if (fsConstants.O_NOFOLLOW === undefined) {
    throw new FileLockError(
      lockPath,
      "O_NOFOLLOW is required for confined lock-file creation.",
    );
  }

  const token = randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    acquiredAt: Date.now(),
  } satisfies ExclusiveLockOwner);

  let delayMs = EXCL_LOCK_INITIAL_DELAY_MS;
  for (;;) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        lockPath,
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          fsConstants.O_NOFOLLOW,
        0o600,
      );
      await handle.writeFile(payload, "utf8");
      await handle.close();
      handle = undefined;
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (handle) {
        await handle.close().catch(() => {});
        await rm(lockPath, { force: true }).catch(() => {});
      }
      if (code !== "EEXIST") {
        throw new FileLockError(
          lockPath,
          "OS exclusive lock acquisition failed; no write was attempted.",
          { cause: error },
        );
      }
    }

    // Lockfile already exists: inspect owner and reclaim if the owning process died.
    let raw: string | null = null;
    try {
      raw = await readFile(lockPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw new FileLockError(
        lockPath,
        "OS exclusive lock inspection failed; no write was attempted.",
        { cause: error },
      );
    }

    const owner = parseExclusiveLockOwner(raw);
    if (owner) {
      if (!isProcessAlive(owner.pid)) {
        await rm(lockPath, { force: true }).catch(() => {});
        continue;
      }
    } else {
      const info = await lstat(lockPath).catch(() => null);
      if (!info) continue;
      if (Date.now() - info.mtimeMs >= EXCL_LOCK_EMPTY_STALE_MS) {
        await rm(lockPath, { force: true }).catch(() => {});
        continue;
      }
    }

    if (options.nonBlocking) {
      throw new FileLockContentionError(lockPath);
    }
    await sleep(delayMs);
    delayMs = Math.min(delayMs * 2, EXCL_LOCK_MAX_DELAY_MS);
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    const current = await readFile(lockPath, "utf8").catch(() => null);
    if (current === null) return;
    const owner = parseExclusiveLockOwner(current);
    if (!owner || owner.token !== token) return;
    await rm(lockPath, { force: true }).catch(() => {});
  };
}

/**
 * Acquire an OS-backed exclusive lock on a stable sibling inode. The empty .lock file
 * intentionally remains: unlinking it can split waiters across old and new inodes. The
 * descriptor owns the lock, so close/process crash releases it without stale owner state.
 * Falls back to an atomic O_CREAT|O_EXCL cross-process lockfile when fs-ext cannot load
 * (such as under Electron's Node ABI).
 */
export async function acquireFileLock(
  filePath: string,
  options: { nonBlocking?: boolean } = {},
): Promise<() => Promise<void>> {
  const lockPath = `${filePath}.lock`;
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  if (!flockImplementation) {
    return acquireExclusiveLockFile(filePath, options);
  }
  if (fsConstants.O_NOFOLLOW === undefined) {
    throw new FileLockError(
      lockPath,
      "O_NOFOLLOW is required for confined lock-file creation.",
    );
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      lockPath,
      fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW,
      0o600,
    );
    await flockFd(handle.fd, options.nonBlocking ? "exnb" : "ex");
  } catch (error) {
    await handle?.close().catch(() => {});
    const code = (error as NodeJS.ErrnoException).code;
    if (options.nonBlocking && (code === "EAGAIN" || code === "EWOULDBLOCK")) {
      throw new FileLockContentionError(lockPath, { cause: error });
    }
    if (error instanceof FileLockError) throw error;
    throw new FileLockError(
      lockPath,
      "OS flock acquisition failed; no write was attempted.",
      { cause: error },
    );
  }

  const locked = handle;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await flockFd(locked.fd, "un");
    } finally {
      // Closing is the final authority even if an explicit unlock reports an error.
      await locked.close();
    }
  };
}

/** Serialize within this process, then use flock as the cross-process authority. */
export function withPathLock<T>(
  filePath: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(filePath);
  const previous = pathQueues.get(key) ?? Promise.resolve();
  const run = async () => {
    const release = await acquireFileLock(key);
    try {
      return await task();
    } finally {
      await release();
    }
  };
  const next = previous.then(run, run);
  const cleanup = () => {
    if (pathQueues.get(key) === tail) pathQueues.delete(key);
  };
  const tail = next.then(cleanup, cleanup);
  pathQueues.set(key, tail);
  return next;
}

/** Wait for already-queued work on a path. */
export async function waitForPath(filePath: string): Promise<void> {
  await pathQueues.get(path.resolve(filePath));
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(directory, "r");
    await handle.datasync();
  } catch {
    // Some platforms/filesystems do not support syncing directory handles.
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Caller must hold withPathLock when concurrent writers are possible. */
export async function writeFileAtomicUnlocked(
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(data);
    await handle.datasync();
    await handle.close();
    handle = undefined;
    await rename(temporary, filePath);
    await syncDirectory(path.dirname(filePath));
  } catch (error) {
    await handle?.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Replace a file while holding its interprocess lock, flushing and renaming atomically. */
export function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  return withPathLock(filePath, () => writeFileAtomicUnlocked(filePath, data));
}

interface LineInspection {
  entries: unknown[];
  validBytes: number;
  complete: boolean;
  needsNewline: boolean;
}

function inspectLines(buffer: Buffer): LineInspection {
  const entries: unknown[] = [];
  let offset = 0;
  let complete = true;
  const decoder = new TextDecoder("utf-8", { fatal: true });

  while (offset < buffer.length) {
    const newline = buffer.indexOf(0x0a, offset);
    const end = newline < 0 ? buffer.length : newline;
    const line = buffer.subarray(offset, end);
    if (line.length > 0) {
      try {
        entries.push(JSON.parse(decoder.decode(line)) as unknown);
      } catch {
        complete = false;
        return { entries, validBytes: offset, complete, needsNewline: false };
      }
    }
    if (newline < 0) {
      return {
        entries,
        validBytes: buffer.length,
        complete,
        needsNewline: buffer.length > 0,
      };
    }
    offset = newline + 1;
  }
  return { entries, validBytes: offset, complete, needsNewline: false };
}

/** Read the valid JSONL prefix while excluding concurrent append/repair writers. */
export async function readJsonLines<T>(filePath: string): Promise<T[]> {
  return withPathLock(filePath, async () => {
    let buffer: Buffer;
    try {
      buffer = await readFile(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return inspectLines(buffer).entries as T[];
  });
}

async function repairJsonLinesUnlocked(filePath: string): Promise<void> {
  let buffer: Buffer;
  try {
    buffer = await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const inspected = inspectLines(buffer);
  if (!inspected.complete) {
    await truncate(filePath, inspected.validBytes);
    const handle = await open(filePath, "r+");
    try {
      await handle.datasync();
    } finally {
      await handle.close();
    }
  } else if (inspected.needsNewline) {
    const handle = await open(filePath, "a", 0o600);
    try {
      await handle.writeFile("\n");
      await handle.datasync();
    } finally {
      await handle.close();
    }
  }
}

function serializeLines(entries: readonly unknown[]): string {
  return entries
    .map((entry) => {
      const line = JSON.stringify(entry);
      if (line === undefined)
        throw new TypeError("JSONL entries must be JSON-serializable.");
      return line + "\n";
    })
    .join("");
}

/** Repair an interrupted tail, append all entries, and flush before resolving. */
export function appendJsonLines(
  filePath: string,
  entries: readonly unknown[],
): Promise<void> {
  if (entries.length === 0) return Promise.resolve();
  const payload = serializeLines(entries);
  return withPathLock(filePath, async () => {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await repairJsonLinesUnlocked(filePath);
    const handle = await open(filePath, "a", 0o600);
    try {
      await handle.writeFile(payload);
      await handle.datasync();
    } finally {
      await handle.close();
    }
  });
}

/** Serialize JSONL entries without touching storage (useful for atomic replacement). */
export function jsonLines(entries: readonly unknown[]): string {
  return serializeLines(entries);
}
