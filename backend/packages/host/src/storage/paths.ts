import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";

/** Resolve a relative name below dataDir, rejecting absolute paths and traversal. */
export function resolveDataPath(
  dataDir: string,
  relativePath: string,
  options: { allowRoot?: boolean } = {},
): string {
  if (typeof relativePath !== "string" || relativePath.includes("\0")) {
    throw new Error("Storage paths must be strings without NUL bytes.");
  }

  // Validate both POSIX and Windows syntax even when running on only one platform.
  if (
    path.posix.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw new Error("Absolute storage paths are not allowed: " + relativePath);
  }

  const portable = relativePath.replaceAll("\\", "/");
  const segments = portable.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new Error("Storage path traversal is not allowed: " + relativePath);
  }

  const root = path.resolve(dataDir);
  const candidate = path.resolve(root, ...portable.split("/"));
  const relative = path.relative(root, candidate);
  if (
    relative.startsWith(".." + path.sep) ||
    relative === ".." ||
    path.isAbsolute(relative)
  ) {
    throw new Error("Storage path escapes the data directory: " + relativePath);
  }
  if ((!relativePath || relative === "") && !options.allowRoot) {
    throw new Error(
      "A storage name must identify a file below the data directory.",
    );
  }
  return candidate;
}

/** Alias emphasizing that the returned path is confined to the data directory. */
export const safeDataPath = resolveDataPath;

/**
 * Resolve a name and check existing ancestors/symlinks as well as lexical traversal.
 * The final component may not exist yet. This is not a substitute for OS openat-style
 * race protection, but prevents accidental follows of links outside the data root.
 */
export async function resolveDataPathAsync(
  dataDir: string,
  relativePath: string,
  options: { allowRoot?: boolean; createRoot?: boolean } = {},
): Promise<string> {
  const candidate = resolveDataPath(dataDir, relativePath, options);
  const root = path.resolve(dataDir);
  if (options.createRoot) await mkdir(root, { recursive: true, mode: 0o700 });

  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate;
    throw error;
  }

  let current = candidate;
  while (true) {
    try {
      await lstat(current);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  const existingReal = await realpath(current);
  const relative = path.relative(rootReal, existingReal);
  if (
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      "Storage path resolves outside the data directory: " + relativePath,
    );
  }
  return candidate;
}
