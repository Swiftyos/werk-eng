import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolDefinition } from "./types";

export const TOOL_OUTPUT_READ_LINES_TOOL = "output_read_lines" as const;
export const TOOL_OUTPUT_GREP_TOOL = "output_grep" as const;
export const TOOL_OUTPUT_JSON_STRUCTURE_TOOL =
  "output_json_structure" as const;
export const TOOL_OUTPUT_JSON_GET_TOOL = "output_json_get" as const;

const LEGACY_TOOL_OUTPUT_ALIASES: Record<string, ToolOutputToolName> = {
  tool_output_read_lines: TOOL_OUTPUT_READ_LINES_TOOL,
  tool_output_grep: TOOL_OUTPUT_GREP_TOOL,
  tool_output_json_structure: TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
  tool_output_json_get: TOOL_OUTPUT_JSON_GET_TOOL,
};

export const TOOL_OUTPUT_TOOLS = [
  TOOL_OUTPUT_READ_LINES_TOOL,
  TOOL_OUTPUT_GREP_TOOL,
  TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
  TOOL_OUTPUT_JSON_GET_TOOL,
] as const;

export type ToolOutputToolName = (typeof TOOL_OUTPUT_TOOLS)[number];

/** Default directory where spilled tool outputs are written for follow-up inspection. */
export const DEFAULT_TOOL_OUTPUT_DIR = path.join(
  os.tmpdir(),
  "engbench-tool-output",
);

/** Tool outputs larger than this UTF-8 byte size are spilled to a file (~3k tokens). */
export const DEFAULT_MAX_INLINE_TOOL_OUTPUT_BYTES = 12_000;

const DEFAULT_READ_LINE_COUNT = 100;
const MAX_READ_LINE_COUNT = 400;
const MAX_READ_LINE_BYTES = 24_000;
const DEFAULT_PREVIEW_LINES = 30;
const MAX_PREVIEW_BYTES = 2_000;
const DEFAULT_JSON_GET_MAX_BYTES = 24_000;
const MIN_JSON_GET_MAX_BYTES = 512;
const MAX_JSON_GET_MAX_BYTES = 100_000;
const MAX_FILE_STEM_SEGMENT = 32;

const TOOL_OUTPUT_TOOL_SET = new Set<string>(TOOL_OUTPUT_TOOLS);

export function isToolOutputTool(name: string): name is ToolOutputToolName {
  return TOOL_OUTPUT_TOOL_SET.has(name);
}

export function resolveToolOutputToolName(
  name: string,
): ToolOutputToolName | undefined {
  if (TOOL_OUTPUT_TOOL_SET.has(name)) return name as ToolOutputToolName;
  return LEGACY_TOOL_OUTPUT_ALIASES[name];
}

export function toolOutputToolDefinitions(): AgentToolDefinition[] {
  return [
    {
      name: TOOL_OUTPUT_READ_LINES_TOOL,
      description:
        "ONLY for spilled tool output files whose exact file_path appeared in a spilled-output notice (NEVER for project files like spine.yaml or workshop.yaml). Reads a 1-based line range.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            minLength: 1,
            description: "Exact file_path from a spilled tool output notice.",
          },
          start_line: {
            type: "integer",
            description: "1-based first line number to read.",
          },
          end_line: {
            type: "integer",
            description:
              "Optional 1-based last line number (inclusive). Defaults to start_line + 99; capped at 400 lines per call.",
          },
          line_numbers: {
            type: "boolean",
            description:
              "Prefix each line with its 1-based line number (default true).",
          },
        },
        required: ["file_path", "start_line"],
        additionalProperties: false,
      },
    },
    {
      name: TOOL_OUTPUT_GREP_TOOL,
      description:
        "ONLY for spilled tool output files whose exact file_path appeared in a spilled-output notice (NEVER for project files; use file_grep for project files). Searches lines for a literal string or regex and returns matching 1-based line numbers.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            minLength: 1,
            description: "Exact file_path from a spilled tool output notice.",
          },
          pattern: {
            type: "string",
            minLength: 1,
            description:
              "Literal substring (default) or JavaScript regex (when regex=true) to search for.",
          },
          ignore_case: {
            type: "boolean",
            description: "Case-insensitive search (default false).",
          },
          regex: {
            type: "boolean",
            description:
              "Treat pattern as a regular expression instead of a literal string (default false).",
          },
          context_lines: {
            type: "integer",
            description:
              "Optional before/after context lines per match (default 0, range 0-5).",
          },
          max_matches: {
            type: "integer",
            description: "Maximum matches to return (default 50, range 1-200).",
          },
        },
        required: ["file_path", "pattern"],
        additionalProperties: false,
      },
    },
    {
      name: TOOL_OUTPUT_JSON_STRUCTURE_TOOL,
      description:
        "ONLY for spilled JSON tool output files whose exact file_path appeared in a spilled-output notice (NEVER for project or schema files). Summarizes keys, types, and array lengths.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            minLength: 1,
            description:
              "Exact file_path from a spilled JSON tool output notice.",
          },
          path: {
            type: "string",
            description:
              "Optional JSON path to inspect (default '$'). Supports dot paths ($.nodes[0]), array indices, and JSON Pointer (/nodes/0).",
          },
          max_depth: {
            type: "integer",
            description:
              "Maximum nesting depth to summarize (default 3, range 1-8).",
          },
          max_keys: {
            type: "integer",
            description:
              "Maximum keys to list per object before summarizing omitted count (default 50, range 1-200).",
          },
        },
        required: ["file_path"],
        additionalProperties: false,
      },
    },
    {
      name: TOOL_OUTPUT_JSON_GET_TOOL,
      description:
        "ONLY for spilled JSON tool output files whose exact file_path appeared in a spilled-output notice (NEVER for project files). Extracts elements via dot paths ($.nodes[0].id), slices ([0:10]), wildcards (nodes[*].id), or JSON Pointer (/nodes/0/id). Does not support filter expressions like [?(@...)].",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          file_path: {
            type: "string",
            minLength: 1,
            description:
              "Exact file_path from a spilled JSON tool output notice.",
          },
          path: {
            type: "string",
            minLength: 1,
            description: "Single JSON path to read.",
          },
          paths: {
            type: "array",
            minItems: 1,
            items: { type: "string", minLength: 1 },
            description: "Multiple JSON paths to read in one call.",
          },
          max_bytes: {
            type: "integer",
            description:
              "Maximum serialized UTF-8 bytes to return (default 24000, range 512-100000). Oversized selections return a structure summary instead.",
          },
        },
        required: ["file_path"],
        additionalProperties: false,
      },
    },
  ];
}

export interface SpillToolOutputOptions {
  toolName: string;
  runId: string;
  callId: string;
  toolOutputDir?: string;
  maxInlineBytes?: number;
}

export interface SpillToolOutputResult {
  spilled: boolean;
  filePath?: string;
  output: unknown;
}

function safeStemSegment(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9_-]/g, "_");
  if (sanitized.length <= MAX_FILE_STEM_SEGMENT) {
    return sanitized || "item";
  }
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 8);
  return `${sanitized.slice(0, 20)}_${hash}`;
}

function tryParseJsonString(
  value: string,
): { ok: true; value: unknown } | { ok: false } {
  const trimmed = value.trim();
  if (
    !(trimmed.startsWith("{") && trimmed.endsWith("}")) &&
    !(trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function buildLinePreview(
  lines: readonly string[],
  maxLines: number,
  maxBytes: number,
): { start_line: number; end_line: number; text: string } {
  const out: string[] = [];
  let bytes = 0;
  const limit = Math.min(lines.length, maxLines);
  for (let index = 0; index < limit; index++) {
    const formatted = `${index + 1}| ${lines[index]!}`;
    const nextBytes =
      bytes + Buffer.byteLength(formatted, "utf8") + (out.length > 0 ? 1 : 0);
    if (out.length > 0 && nextBytes > maxBytes) break;
    out.push(formatted);
    bytes = nextBytes;
  }
  return {
    start_line: 1,
    end_line: Math.max(1, out.length),
    text: out.join("\n"),
  };
}

/**
 * Spill a large tool output to a file under `toolOutputDir` and return a compact
 * notice telling the agent where it is and which inspection tools to use.
 */
export async function spillToolOutputIfLarge(
  output: unknown,
  options: SpillToolOutputOptions,
): Promise<SpillToolOutputResult> {
  const maxInlineBytes =
    options.maxInlineBytes ?? DEFAULT_MAX_INLINE_TOOL_OUTPUT_BYTES;
  const compact = JSON.stringify(output ?? null);
  const compactBytes = Buffer.byteLength(compact, "utf8");
  if (compactBytes <= maxInlineBytes) {
    return { spilled: false, output };
  }

  const toolOutputDir = options.toolOutputDir ?? DEFAULT_TOOL_OUTPUT_DIR;
  let format: "json" | "text" = "json";
  let jsonValue: unknown = output;
  let fileText: string;

  if (typeof output === "string") {
    const parsed = tryParseJsonString(output);
    if (parsed.ok) {
      format = "json";
      jsonValue = parsed.value;
      fileText = JSON.stringify(parsed.value, null, 2);
    } else {
      format = "text";
      jsonValue = undefined;
      fileText = output;
    }
  } else {
    format = "json";
    fileText = JSON.stringify(output ?? null, null, 2);
  }

  const ext = format === "json" ? "json" : "txt";
  const fileName = `${safeStemSegment(options.runId)}_${safeStemSegment(options.callId)}_${randomUUID().slice(0, 8)}.${ext}`;
  const filePath = path.join(toolOutputDir, fileName);

  await mkdir(toolOutputDir, { recursive: true });
  await writeFile(filePath, fileText, { flag: "wx", mode: 0o600 });

  const lines = fileText.split("\n");
  const fileBytes = Buffer.byteLength(fileText, "utf8");
  const preview = buildLinePreview(
    lines,
    DEFAULT_PREVIEW_LINES,
    MAX_PREVIEW_BYTES,
  );
  const jsonStructure =
    format === "json"
      ? summarizeJsonStructure(jsonValue, { maxDepth: 2, maxKeys: 30 })
      : undefined;

  return {
    spilled: true,
    filePath,
    output: {
      _spilled_tool_output: true,
      file_path: filePath,
      tool_name: options.toolName,
      format,
      bytes: fileBytes,
      lines: lines.length,
      ...(jsonStructure !== undefined ? { json_structure: jsonStructure } : {}),
      preview_lines: preview,
      message:
        `Tool output (${fileBytes} bytes, ${lines.length} lines) was saved to ${filePath}. ` +
        `Do not re-run the tool. Use ${TOOL_OUTPUT_READ_LINES_TOOL} to read line ranges, ${TOOL_OUTPUT_GREP_TOOL} to search lines` +
        (format === "json"
          ? `, ${TOOL_OUTPUT_JSON_STRUCTURE_TOOL} to inspect nested JSON structure, or ${TOOL_OUTPUT_JSON_GET_TOOL} to read specific JSON elements.`
          : "."),
    },
  };
}

export interface JsonStructureOptions {
  maxDepth?: number;
  maxKeys?: number;
}

function typeOfJson(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Produce a compact structural summary of any JSON value (types, keys, lengths, sample shapes). */
export function summarizeJsonStructure(
  value: unknown,
  options: JsonStructureOptions = {},
  depth = 0,
): unknown {
  const maxDepth = Math.max(1, Math.min(8, options.maxDepth ?? 3));
  const maxKeys = Math.max(1, Math.min(200, options.maxKeys ?? 50));

  if (value === null) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (typeof value === "string") {
    return value.length > 120
      ? { type: "string", length: value.length }
      : "string";
  }

  if (Array.isArray(value)) {
    const itemTypes = Array.from(
      new Set(value.slice(0, 100).map((item) => typeOfJson(item))),
    );
    if (value.length === 0) {
      return { type: "array", length: 0 };
    }
    if (depth >= maxDepth) {
      return {
        type: "array",
        length: value.length,
        item_types: itemTypes,
      };
    }
    return {
      type: "array",
      length: value.length,
      item_types: itemTypes,
      sample_item: summarizeJsonStructure(value[0], options, depth + 1),
    };
  }

  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const allKeys = Object.keys(record);
    if (depth >= maxDepth) {
      const sampleKeys = allKeys.slice(0, Math.min(maxKeys, 12));
      return {
        type: "object",
        key_count: allKeys.length,
        sample_keys: sampleKeys,
        ...(allKeys.length > sampleKeys.length
          ? { omitted_keys: allKeys.length - sampleKeys.length }
          : {}),
      };
    }
    const keys: Record<string, unknown> = {};
    const shownKeys = allKeys.slice(0, maxKeys);
    for (const key of shownKeys) {
      keys[key] = summarizeJsonStructure(record[key], options, depth + 1);
    }
    return {
      type: "object",
      key_count: allKeys.length,
      keys,
      ...(allKeys.length > shownKeys.length
        ? { omitted_keys: allKeys.length - shownKeys.length }
        : {}),
    };
  }

  return typeof value;
}

type PathToken =
  | { kind: "key"; key: string }
  | { kind: "index"; index: number }
  | { kind: "slice"; start?: number; end?: number }
  | { kind: "wildcard" };

function parseJsonPath(rawPath: string): PathToken[] {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "$" || trimmed === "/") {
    return [];
  }

  // RFC 6901 JSON Pointer support (e.g. "/nodes/0/requirements")
  if (trimmed.startsWith("/")) {
    return trimmed
      .slice(1)
      .split("/")
      .map((segment): PathToken => {
        const decoded = segment.replace(/~1/g, "/").replace(/~0/g, "~");
        if (decoded === "*") return { kind: "wildcard" };
        if (/^-?\d+$/.test(decoded)) {
          return { kind: "index", index: Number.parseInt(decoded, 10) };
        }
        return { kind: "key", key: decoded };
      });
  }

  const tokens: PathToken[] = [];
  let cursor = 0;
  if (trimmed[cursor] === "$") {
    cursor++;
    if (trimmed[cursor] === ".") cursor++;
  }

  while (cursor < trimmed.length) {
    const ch = trimmed[cursor]!;
    if (ch === ".") {
      cursor++;
      continue;
    }
    if (ch === "[") {
      cursor++;
      while (cursor < trimmed.length && trimmed[cursor] === " ") cursor++;
      const quote = trimmed[cursor];
      if (quote === '"' || quote === "'") {
        cursor++;
        let key = "";
        while (cursor < trimmed.length && trimmed[cursor] !== quote) {
          if (trimmed[cursor] === "\\" && cursor + 1 < trimmed.length) {
            cursor++;
          }
          key += trimmed[cursor]!;
          cursor++;
        }
        if (trimmed[cursor] !== quote) {
          throw new Error(`Unterminated quoted key in JSON path: ${rawPath}`);
        }
        cursor++;
        while (cursor < trimmed.length && trimmed[cursor] === " ") cursor++;
        if (trimmed[cursor] !== "]") {
          throw new Error(`Expected ']' in JSON path: ${rawPath}`);
        }
        cursor++;
        tokens.push({ kind: "key", key });
        continue;
      }

      const close = trimmed.indexOf("]", cursor);
      if (close === -1) {
        throw new Error(`Unterminated '[' in JSON path: ${rawPath}`);
      }
      const inside = trimmed.slice(cursor, close).trim();
      cursor = close + 1;

      if (inside === "*") {
        tokens.push({ kind: "wildcard" });
      } else if (inside.includes(":")) {
        const parts = inside.split(":");
        if (parts.length !== 2) {
          throw new Error(
            `Invalid array slice '[${inside}]' in JSON path: ${rawPath}`,
          );
        }
        const [startRaw, endRaw] = parts.map((p) => p.trim());
        const start =
          startRaw === "" ? undefined : Number.parseInt(startRaw!, 10);
        const end = endRaw === "" ? undefined : Number.parseInt(endRaw!, 10);
        if (
          (start !== undefined && Number.isNaN(start)) ||
          (end !== undefined && Number.isNaN(end))
        ) {
          throw new Error(
            `Invalid array slice '[${inside}]' in JSON path: ${rawPath}`,
          );
        }
        tokens.push({ kind: "slice", start, end });
      } else if (/^-?\d+$/.test(inside)) {
        tokens.push({ kind: "index", index: Number.parseInt(inside, 10) });
      } else {
        throw new Error(
          `Invalid bracket expression '[${inside}]' in JSON path: ${rawPath}`,
        );
      }
      continue;
    }

    let end = cursor;
    while (
      end < trimmed.length &&
      trimmed[end] !== "." &&
      trimmed[end] !== "["
    ) {
      end++;
    }
    const segment = trimmed.slice(cursor, end);
    cursor = end;
    if (segment === "*") {
      tokens.push({ kind: "wildcard" });
    } else if (segment.length > 0) {
      tokens.push({ kind: "key", key: segment });
    }
  }

  return tokens;
}

function resolveTokens(
  current: unknown,
  tokens: readonly PathToken[],
  offset = 0,
): { found: boolean; value: unknown } {
  if (offset >= tokens.length) {
    return { found: true, value: current };
  }
  if (current === null || current === undefined) {
    return { found: false, value: undefined };
  }
  const token = tokens[offset]!;

  if (token.kind === "key") {
    if (Array.isArray(current)) {
      if (/^-?\d+$/.test(token.key)) {
        const idx = Number.parseInt(token.key, 10);
        const normalized = idx < 0 ? current.length + idx : idx;
        if (normalized < 0 || normalized >= current.length) {
          return { found: false, value: undefined };
        }
        return resolveTokens(current[normalized], tokens, offset + 1);
      }
      return { found: false, value: undefined };
    }
    if (typeof current !== "object") {
      return { found: false, value: undefined };
    }
    const record = current as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, token.key)) {
      return { found: false, value: undefined };
    }
    return resolveTokens(record[token.key], tokens, offset + 1);
  }

  if (token.kind === "index") {
    if (!Array.isArray(current)) {
      return { found: false, value: undefined };
    }
    const normalized =
      token.index < 0 ? current.length + token.index : token.index;
    if (normalized < 0 || normalized >= current.length) {
      return { found: false, value: undefined };
    }
    return resolveTokens(current[normalized], tokens, offset + 1);
  }

  if (token.kind === "slice") {
    if (!Array.isArray(current)) {
      return { found: false, value: undefined };
    }
    const sliced = current.slice(token.start, token.end);
    if (offset + 1 >= tokens.length) {
      return { found: true, value: sliced };
    }
    const mapped = sliced
      .map((item) => resolveTokens(item, tokens, offset + 1))
      .filter((entry) => entry.found)
      .map((entry) => entry.value);
    return { found: mapped.length > 0, value: mapped };
  }

  // wildcard
  if (Array.isArray(current)) {
    if (offset + 1 >= tokens.length) {
      return { found: true, value: current };
    }
    const mapped = current
      .map((item) => resolveTokens(item, tokens, offset + 1))
      .filter((entry) => entry.found)
      .map((entry) => entry.value);
    return { found: mapped.length > 0, value: mapped };
  }
  if (typeof current === "object") {
    const values = Object.values(current as Record<string, unknown>);
    if (offset + 1 >= tokens.length) {
      return { found: true, value: values };
    }
    const mapped = values
      .map((item) => resolveTokens(item, tokens, offset + 1))
      .filter((entry) => entry.found)
      .map((entry) => entry.value);
    return { found: mapped.length > 0, value: mapped };
  }
  return { found: false, value: undefined };
}

/** Resolve a JSON path against a parsed JSON value. */
export function selectJsonPath(
  root: unknown,
  rawPath: string,
): { found: boolean; value: unknown } {
  const tokens = parseJsonPath(rawPath);
  return resolveTokens(root, tokens, 0);
}

/**
 * Verify that `filePath` is an existing regular file strictly inside `toolOutputDir`
 * (blocking relative paths, `..` traversal, and symlinks escaping `toolOutputDir`).
 */
async function resolveScopedToolOutputFile(
  filePath: string,
  toolOutputDir: string,
): Promise<string> {
  if (!path.isAbsolute(filePath)) {
    throw new Error(
      `Spilled tool output path must be an absolute path inside ${toolOutputDir}.`,
    );
  }
  const realRoot = await realpath(toolOutputDir).catch(() => null);
  if (!realRoot) {
    throw new Error(`No spilled tool output file exists at ${filePath}.`);
  }
  const realTarget = await realpath(filePath).catch(() => null);
  if (!realTarget) {
    throw new Error(`Spilled tool output file not found: ${filePath}.`);
  }
  const relative = path.relative(realRoot, realTarget);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(
      `Access denied: ${filePath} is outside the spilled tool output directory.`,
    );
  }
  return realTarget;
}

export interface ExecuteToolOutputToolOptions {
  toolOutputDir?: string;
}

/** Execute one of the read-only spilled tool output inspection tools. */
export async function executeToolOutputTool(
  name: ToolOutputToolName,
  input: Record<string, unknown>,
  options: ExecuteToolOutputToolOptions = {},
): Promise<unknown> {
  const toolOutputDir = options.toolOutputDir ?? DEFAULT_TOOL_OUTPUT_DIR;
  const filePath = String(input.file_path ?? "");
  const resolvedPath = await resolveScopedToolOutputFile(
    filePath,
    toolOutputDir,
  );
  const rawText = await readFile(resolvedPath, "utf8");

  if (name === TOOL_OUTPUT_READ_LINES_TOOL) {
    const startLine = Number(input.start_line);
    if (!Number.isInteger(startLine) || startLine < 1) {
      throw new Error("start_line must be an integer >= 1.");
    }
    const requestedEnd =
      input.end_line !== undefined
        ? Number(input.end_line)
        : startLine + DEFAULT_READ_LINE_COUNT - 1;
    if (!Number.isInteger(requestedEnd) || requestedEnd < startLine) {
      throw new Error("end_line must be an integer >= start_line.");
    }
    const lineNumbers =
      input.line_numbers !== undefined ? Boolean(input.line_numbers) : true;

    const allLines = rawText.split("\n");
    const totalLines = allLines.length;
    if (startLine > totalLines) {
      return {
        file_path: filePath,
        start_line: startLine,
        end_line: startLine - 1,
        total_lines: totalLines,
        truncated: false,
        content: "",
        note: `Requested start_line ${startLine} is past end of file (${totalLines} lines).`,
      };
    }

    const cappedEnd = Math.min(
      totalLines,
      requestedEnd,
      startLine + MAX_READ_LINE_COUNT - 1,
    );
    const out: string[] = [];
    let bytes = 0;
    let byteTruncated = false;
    for (let line = startLine; line <= cappedEnd; line++) {
      const text = allLines[line - 1]!;
      const formatted = lineNumbers ? `${line}| ${text}` : text;
      const nextBytes =
        bytes + Buffer.byteLength(formatted, "utf8") + (out.length > 0 ? 1 : 0);
      if (out.length > 0 && nextBytes > MAX_READ_LINE_BYTES) {
        byteTruncated = true;
        break;
      }
      out.push(formatted);
      bytes = nextBytes;
    }
    const actualEnd = startLine + out.length - 1;
    const truncated =
      actualEnd < Math.min(totalLines, requestedEnd) || byteTruncated;

    return {
      file_path: filePath,
      start_line: startLine,
      end_line: actualEnd,
      total_lines: totalLines,
      truncated,
      content: out.join("\n"),
      ...(truncated
        ? {
            next_start_line: actualEnd + 1,
            note: `Output capped at ${out.length} lines (${bytes} bytes). Call ${TOOL_OUTPUT_READ_LINES_TOOL} with start_line=${actualEnd + 1} to continue.`,
          }
        : {}),
    };
  }

  if (name === TOOL_OUTPUT_GREP_TOOL) {
    const pattern = String(input.pattern ?? "");
    if (!pattern) {
      throw new Error("pattern must be a non-empty string.");
    }
    const ignoreCase = Boolean(input.ignore_case);
    const isRegex = Boolean(input.regex);
    const contextLines =
      input.context_lines !== undefined
        ? Math.max(0, Math.min(5, Math.floor(Number(input.context_lines))))
        : 0;
    const maxMatches =
      input.max_matches !== undefined
        ? Math.max(1, Math.min(200, Math.floor(Number(input.max_matches))))
        : 50;

    let matcher: (line: string) => boolean;
    if (isRegex) {
      let re: RegExp;
      try {
        re = new RegExp(pattern, ignoreCase ? "i" : "");
      } catch (error) {
        throw new Error(
          `Invalid regex pattern "${pattern}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      matcher = (line) => re.test(line);
    } else if (ignoreCase) {
      const needle = pattern.toLowerCase();
      matcher = (line) => line.toLowerCase().includes(needle);
    } else {
      matcher = (line) => line.includes(pattern);
    }

    const allLines = rawText.split("\n");
    const matches: Array<{ line: number; text: string; context?: string }> = [];
    let totalMatches = 0;
    let bytes = 0;
    let truncated = false;
    const maxGrepBytes = 16_000;

    for (let i = 0; i < allLines.length; i++) {
      const lineText = allLines[i]!;
      if (!matcher(lineText)) continue;
      totalMatches++;
      if (truncated) continue;
      if (matches.length >= maxMatches) {
        truncated = true;
        continue;
      }
      const clippedLine =
        lineText.length > 300 ? lineText.slice(0, 300) + "..." : lineText;
      const entry: { line: number; text: string; context?: string } = {
        line: i + 1,
        text: clippedLine,
      };
      if (contextLines > 0) {
        const start = Math.max(0, i - contextLines);
        const end = Math.min(allLines.length - 1, i + contextLines);
        const ctx: string[] = [];
        for (let c = start; c <= end; c++) {
          const marker = c === i ? ">" : " ";
          const rawCtx = allLines[c]!;
          const clipped =
            rawCtx.length > 300 ? rawCtx.slice(0, 300) + "..." : rawCtx;
          ctx.push(`${marker}${c + 1}| ${clipped}`);
        }
        entry.context = ctx.join("\n");
      }
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
      if (matches.length > 0 && bytes + entryBytes > maxGrepBytes) {
        truncated = true;
        continue;
      }
      matches.push(entry);
      bytes += entryBytes;
    }

    return {
      file_path: filePath,
      pattern,
      total_lines: allLines.length,
      total_matches: totalMatches,
      returned_matches: matches.length,
      truncated,
      matches,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `File ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}. Use ${TOOL_OUTPUT_READ_LINES_TOOL} or ${TOOL_OUTPUT_GREP_TOOL} instead.`,
    );
  }

  if (name === TOOL_OUTPUT_JSON_STRUCTURE_TOOL) {
    const queryPath =
      typeof input.path === "string" && input.path.trim()
        ? input.path.trim()
        : "$";
    const maxDepth =
      input.max_depth !== undefined
        ? Math.max(1, Math.min(8, Number(input.max_depth)))
        : 3;
    const maxKeys =
      input.max_keys !== undefined
        ? Math.max(1, Math.min(200, Number(input.max_keys)))
        : 50;

    const selected = selectJsonPath(parsed, queryPath);
    if (!selected.found) {
      return {
        file_path: filePath,
        path: queryPath,
        found: false,
        error: `JSON path not found: ${queryPath}`,
      };
    }

    return {
      file_path: filePath,
      path: queryPath,
      found: true,
      type: typeOfJson(selected.value),
      structure: summarizeJsonStructure(selected.value, { maxDepth, maxKeys }),
    };
  }

  // TOOL_OUTPUT_JSON_GET_TOOL
  const singlePath =
    typeof input.path === "string" && input.path.trim()
      ? input.path.trim()
      : undefined;
  const multiPaths = Array.isArray(input.paths)
    ? input.paths.map((item) => String(item).trim()).filter(Boolean)
    : undefined;
  if (!singlePath && (!multiPaths || multiPaths.length === 0)) {
    throw new Error(
      "tool_output_json_get requires either 'path' (string) or 'paths' (non-empty string array).",
    );
  }
  const maxBytes =
    input.max_bytes !== undefined
      ? Math.max(
          MIN_JSON_GET_MAX_BYTES,
          Math.min(MAX_JSON_GET_MAX_BYTES, Number(input.max_bytes)),
        )
      : DEFAULT_JSON_GET_MAX_BYTES;

  if (singlePath && (!multiPaths || multiPaths.length === 0)) {
    const selected = selectJsonPath(parsed, singlePath);
    if (!selected.found) {
      return {
        file_path: filePath,
        path: singlePath,
        found: false,
      };
    }
    const serialized = JSON.stringify(selected.value ?? null);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > maxBytes) {
      return {
        file_path: filePath,
        path: singlePath,
        found: true,
        truncated: true,
        bytes,
        max_bytes: maxBytes,
        json_structure: summarizeJsonStructure(selected.value, {
          maxDepth: 2,
          maxKeys: 30,
        }),
        message: `Selected element (${bytes} bytes) exceeds max_bytes (${maxBytes}). Narrow the path, use array slicing (e.g. [0:10]), or inspect with ${TOOL_OUTPUT_READ_LINES_TOOL} / ${TOOL_OUTPUT_GREP_TOOL}.`,
      };
    }
    return {
      file_path: filePath,
      path: singlePath,
      found: true,
      bytes,
      value: selected.value ?? null,
    };
  }

  const allPaths = [...(singlePath ? [singlePath] : []), ...(multiPaths ?? [])];
  let remainingBytes = maxBytes;
  const results = allPaths.map((queryPath) => {
    const selected = selectJsonPath(parsed, queryPath);
    if (!selected.found) {
      return { path: queryPath, found: false };
    }
    const serialized = JSON.stringify(selected.value ?? null);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > remainingBytes) {
      return {
        path: queryPath,
        found: true,
        truncated: true,
        bytes,
        json_structure: summarizeJsonStructure(selected.value, {
          maxDepth: 2,
          maxKeys: 20,
        }),
        message: `Element (${bytes} bytes) exceeds remaining byte budget (${remainingBytes}). Narrow the path or slice arrays.`,
      };
    }
    remainingBytes -= bytes;
    return {
      path: queryPath,
      found: true,
      bytes,
      value: selected.value ?? null,
    };
  });

  return {
    file_path: filePath,
    results,
  };
}
