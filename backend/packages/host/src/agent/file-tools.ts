import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentToolDefinition } from "./types";

export const FILE_READ_LINES_TOOL = "file_read_lines" as const;
export const FILE_GREP_TOOL = "file_grep" as const;

export const PROJECT_FILE_TOOLS = [
  FILE_READ_LINES_TOOL,
  FILE_GREP_TOOL,
] as const;

export type ProjectFileToolName = (typeof PROJECT_FILE_TOOLS)[number];

const PROJECT_FILE_TOOL_SET = new Set<string>(PROJECT_FILE_TOOLS);

const DEFAULT_READ_LINES = 100;
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 16_000;
const DEFAULT_GREP_MATCHES = 50;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_CONTEXT_LINES = 5;
const MAX_GREP_BYTES = 16_000;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_FILES = 1_000;

const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  "dist",
  "build",
  "target",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".tgz",
  ".wasm",
  ".bin",
  ".glb",
  ".usdc",
  ".usdz",
  ".stl",
  ".3mf",
  ".mp4",
  ".mov",
  ".sqlite",
  ".db",
]);

export function isProjectFileTool(name: string): name is ProjectFileToolName {
  return PROJECT_FILE_TOOL_SET.has(name);
}

export function projectFileToolDefinitions(): AgentToolDefinition[] {
  return [
    {
      name: FILE_READ_LINES_TOOL,
      description:
        "Read N lines at a time from a text file inside the current project workspace (e.g. spine.yaml, workshop.yaml, scripts/part.py, runs/*/run.json). Read-only and confined to the run's project directory.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            minLength: 1,
            description:
              "Project-relative file path to read (e.g. 'spine.yaml', 'scripts/enclosure.py').",
          },
          start_line: {
            type: "integer",
            description: "1-based first line number to read (default 1).",
          },
          num_lines: {
            type: "integer",
            description:
              "Number of lines to read (default 100, range 1-400). Use next_start_line to paginate.",
          },
          line_numbers: {
            type: "boolean",
            description:
              "Prefix each line with its 1-based line number (default true).",
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: FILE_GREP_TOOL,
      description:
        "Search text files inside the current project workspace for a literal string or regular expression. Returns matching file paths, 1-based line numbers, and optional context lines. Read-only and confined to the run's project directory.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            minLength: 1,
            description:
              "Substring (default) or regular expression (when regex=true) to search for.",
          },
          path: {
            type: "string",
            minLength: 1,
            description:
              "Optional project-relative file or subdirectory to narrow the search (default '.').",
          },
          glob: {
            type: "string",
            minLength: 1,
            description:
              "Optional filename glob filter (e.g. '*.py', '*.yaml', '*.json').",
          },
          ignore_case: {
            type: "boolean",
            description: "Case-insensitive search (default false).",
          },
          regex: {
            type: "boolean",
            description:
              "Treat pattern as a JavaScript regular expression instead of a literal substring (default false).",
          },
          context_lines: {
            type: "integer",
            description:
              "Optional lines of before/after context per match (default 0, range 0-5).",
          },
          max_matches: {
            type: "integer",
            description:
              "Maximum matches to return (default 50, range 1-200).",
          },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  ];
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function resolveScopedProjectPath(
  projectPath: string,
  requestedPath: string,
  cwd?: string,
): Promise<{ rootReal: string; targetReal: string; relPath: string }> {
  if (!projectPath.trim()) {
    throw new Error(
      "Project file tools require a trusted projectPath in the run scope.",
    );
  }
  const baseProject = path.isAbsolute(projectPath)
    ? projectPath
    : path.resolve(cwd ?? process.cwd(), projectPath);
  const rootReal = await realpath(baseProject);
  const trimmed = requestedPath.trim();
  if (!trimmed) {
    throw new Error("path must be a non-empty project-relative path.");
  }
  if (path.isAbsolute(trimmed)) {
    throw new Error(
      `Path "${trimmed}" must be relative to the project root (not absolute).`,
    );
  }
  const resolved = path.resolve(rootReal, trimmed);
  if (!isInsideRoot(rootReal, resolved)) {
    throw new Error(
      `Path "${trimmed}" escapes the project workspace boundary.`,
    );
  }
  const targetReal = await realpath(resolved);
  if (!isInsideRoot(rootReal, targetReal)) {
    throw new Error(
      `Path "${trimmed}" resolves via symlink outside the project workspace boundary.`,
    );
  }
  const relPath = path.relative(rootReal, targetReal) || ".";
  return { rootReal, targetReal, relPath };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, "i");
}

function buildLineMatcher(
  pattern: string,
  regex: boolean,
  ignoreCase: boolean,
): (line: string) => boolean {
  if (regex) {
    let re: RegExp;
    try {
      re = new RegExp(pattern, ignoreCase ? "i" : "");
    } catch (error) {
      throw new Error(
        `Invalid regex pattern "${pattern}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return (line) => re.test(line);
  }
  if (ignoreCase) {
    const needle = pattern.toLowerCase();
    return (line) => line.toLowerCase().includes(needle);
  }
  return (line) => line.includes(pattern);
}

async function looksBinary(filePath: string): Promise<boolean> {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await handle.read(buf, 0, 512, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    await handle.close();
  }
}

async function collectFiles(
  rootReal: string,
  startReal: string,
  globRegex: RegExp | undefined,
  out: Array<{ fullPath: string; relPath: string }>,
): Promise<void> {
  if (out.length >= MAX_GREP_FILES) return;
  const info = await stat(startReal);
  if (info.isFile()) {
    const rel = path.relative(rootReal, startReal);
    if (!globRegex || globRegex.test(path.basename(rel))) {
      out.push({ fullPath: startReal, relPath: rel });
    }
    return;
  }
  if (!info.isDirectory()) return;

  const entries = await readdir(startReal, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= MAX_GREP_FILES) return;
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    const child = path.join(startReal, entry.name);
    let childReal: string;
    try {
      childReal = await realpath(child);
    } catch {
      continue;
    }
    if (!isInsideRoot(rootReal, childReal)) continue;
    if (entry.isDirectory()) {
      await collectFiles(rootReal, childReal, globRegex, out);
    } else if (entry.isFile()) {
      const rel = path.relative(rootReal, childReal);
      if (!globRegex || globRegex.test(entry.name)) {
        out.push({ fullPath: childReal, relPath: rel });
      }
    }
  }
}

export interface ExecuteProjectFileToolOptions {
  projectPath: string;
  cwd?: string;
}

/** Execute a read-only project-scoped file tool (`file_read_lines` or `file_grep`). */
export async function executeProjectFileTool(
  name: ProjectFileToolName,
  input: Record<string, unknown>,
  options: ExecuteProjectFileToolOptions,
): Promise<unknown> {
  if (name === FILE_READ_LINES_TOOL) {
    const requestedPath = String(input.path ?? "");
    const { targetReal, relPath } = await resolveScopedProjectPath(
      options.projectPath,
      requestedPath,
      options.cwd,
    );
    const info = await stat(targetReal);
    if (!info.isFile()) {
      throw new Error(`Path "${relPath}" is not a regular file.`);
    }
    if (await looksBinary(targetReal)) {
      throw new Error(
        `File "${relPath}" appears to be binary (${info.size} bytes) and cannot be read as UTF-8 lines.`,
      );
    }

    const startLine =
      input.start_line !== undefined ? Number(input.start_line) : 1;
    if (!Number.isInteger(startLine) || startLine < 1) {
      throw new Error("start_line must be an integer >= 1.");
    }
    const numLines =
      input.num_lines !== undefined
        ? Number(input.num_lines)
        : DEFAULT_READ_LINES;
    if (!Number.isInteger(numLines) || numLines < 1) {
      throw new Error("num_lines must be an integer >= 1.");
    }
    const cappedCount = Math.min(numLines, MAX_READ_LINES);
    const lineNumbers =
      input.line_numbers !== undefined ? Boolean(input.line_numbers) : true;

    const rawText = await readFile(targetReal, "utf8");
    const allLines = rawText.split("\n");
    const totalLines = allLines.length;
    if (startLine > totalLines) {
      return {
        path: relPath,
        start_line: startLine,
        end_line: startLine - 1,
        total_lines: totalLines,
        has_more: false,
        content: "",
        note: `Requested start_line ${startLine} is past end of file (${totalLines} lines).`,
      };
    }

    const targetEnd = Math.min(totalLines, startLine + cappedCount - 1);
    const out: string[] = [];
    let bytes = 0;
    let byteTruncated = false;
    for (let line = startLine; line <= targetEnd; line++) {
      const text = allLines[line - 1]!;
      const formatted = lineNumbers ? `${line}| ${text}` : text;
      const nextBytes =
        bytes + Buffer.byteLength(formatted, "utf8") + (out.length > 0 ? 1 : 0);
      if (out.length > 0 && nextBytes > MAX_READ_BYTES) {
        byteTruncated = true;
        break;
      }
      out.push(formatted);
      bytes = nextBytes;
    }
    const actualEnd = startLine + out.length - 1;
    const hasMore = actualEnd < totalLines;
    return {
      path: relPath,
      start_line: startLine,
      end_line: actualEnd,
      total_lines: totalLines,
      has_more: hasMore,
      ...(hasMore ? { next_start_line: actualEnd + 1 } : {}),
      ...(byteTruncated
        ? {
            note: `Output capped at ${out.length} lines (${bytes} bytes). Call ${FILE_READ_LINES_TOOL} with start_line=${actualEnd + 1} to continue.`,
          }
        : {}),
      content: out.join("\n"),
    };
  }

  // FILE_GREP_TOOL
  const pattern = String(input.pattern ?? "");
  if (!pattern) {
    throw new Error("pattern must be a non-empty string.");
  }
  const requestedPath =
    typeof input.path === "string" && input.path.trim()
      ? input.path.trim()
      : ".";
  const { rootReal, targetReal, relPath } = await resolveScopedProjectPath(
    options.projectPath,
    requestedPath,
    options.cwd,
  );
  const globStr =
    typeof input.glob === "string" && input.glob.trim()
      ? input.glob.trim()
      : undefined;
  const globRegex = globStr ? globToRegExp(globStr) : undefined;
  const ignoreCase = Boolean(input.ignore_case);
  const isRegex = Boolean(input.regex);
  const contextLines =
    input.context_lines !== undefined
      ? Math.max(
          0,
          Math.min(MAX_GREP_CONTEXT_LINES, Math.floor(Number(input.context_lines))),
        )
      : 0;
  const maxMatches =
    input.max_matches !== undefined
      ? Math.max(
          1,
          Math.min(MAX_GREP_MATCHES, Math.floor(Number(input.max_matches))),
        )
      : DEFAULT_GREP_MATCHES;

  const matcher = buildLineMatcher(pattern, isRegex, ignoreCase);
  const files: Array<{ fullPath: string; relPath: string }> = [];
  await collectFiles(rootReal, targetReal, globRegex, files);

  const matches: Array<{
    path: string;
    line: number;
    text: string;
    context?: string;
  }> = [];
  let totalMatches = 0;
  let searchedFiles = 0;
  let bytes = 0;
  let truncated = false;

  for (const file of files) {
    let info;
    try {
      info = await stat(file.fullPath);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > MAX_GREP_FILE_BYTES) continue;
    if (await looksBinary(file.fullPath)) continue;

    let raw: string;
    try {
      raw = await readFile(file.fullPath, "utf8");
    } catch {
      continue;
    }
    searchedFiles++;
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      if (!matcher(lineText)) continue;
      totalMatches++;
      if (truncated) continue;
      if (matches.length >= maxMatches) {
        truncated = true;
        continue;
      }
      const clippedLine =
        lineText.length > 300 ? lineText.slice(0, 300) + "..." : lineText;
      const entry: {
        path: string;
        line: number;
        text: string;
        context?: string;
      } = {
        path: file.relPath,
        line: i + 1,
        text: clippedLine,
      };
      if (contextLines > 0) {
        const start = Math.max(0, i - contextLines);
        const end = Math.min(lines.length - 1, i + contextLines);
        const ctx: string[] = [];
        for (let c = start; c <= end; c++) {
          const marker = c === i ? ">" : " ";
          const rawCtx = lines[c]!;
          const clipped =
            rawCtx.length > 300 ? rawCtx.slice(0, 300) + "..." : rawCtx;
          ctx.push(`${marker}${c + 1}| ${clipped}`);
        }
        entry.context = ctx.join("\n");
      }
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
      if (matches.length > 0 && bytes + entryBytes > MAX_GREP_BYTES) {
        truncated = true;
        continue;
      }
      matches.push(entry);
      bytes += entryBytes;
    }
  }

  return {
    path: relPath,
    pattern,
    searched_files: searchedFiles,
    total_matches: totalMatches,
    returned_matches: matches.length,
    truncated,
    matches,
  };
}
