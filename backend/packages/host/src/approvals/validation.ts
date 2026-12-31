import type { ApprovalStatus } from "@engbench/protocol";

export const MAX_APPROVAL_ID = 200;
export const MAX_APPROVAL_METHOD = 200;
export const MAX_APPROVAL_PROJECT_PATH = 4096;
export const MAX_APPROVAL_REASON = 1000;
export const MAX_APPROVAL_INPUT_CHARS = 1_000_000;
export const MAX_APPROVAL_LIMIT = 500;
export const DEFAULT_APPROVAL_LIMIT = 100;
export const MAX_APPROVAL_TIMEOUT_MS = 86_400_000;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const METHOD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const STATUSES = new Set<ApprovalStatus>([
  "pending",
  "approved",
  "denied",
  "expired",
]);

export function cleanApprovalId(value: string, label = "Approval id"): string {
  const cleaned = cleanString(value, label, MAX_APPROVAL_ID);
  if (!ID_PATTERN.test(cleaned)) {
    throw new TypeError(
      `${label} must start with an alphanumeric and contain only alphanumerics, ., _, or -.`,
    );
  }
  return cleaned;
}

export function cleanApprovalMethod(value: string): string {
  const cleaned = cleanString(value, "Approval method", MAX_APPROVAL_METHOD);
  if (!METHOD_PATTERN.test(cleaned))
    throw new TypeError("Approval method contains invalid characters.");
  return cleaned;
}

export function cleanApprovalProjectPath(value: string): string {
  const cleaned = cleanString(
    value,
    "Approval project path",
    MAX_APPROVAL_PROJECT_PATH,
  );
  if (/[\u0000-\u001f\u007f]/.test(cleaned)) {
    throw new TypeError("Approval project path contains control characters.");
  }
  return cleaned;
}

export function cleanApprovalScopeId(
  value: string | undefined,
  label: string,
): string | undefined {
  return value === undefined ? undefined : cleanApprovalId(value, label);
}

export function cleanApprovalActor(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const cleaned = cleanString(value, "Approval actor", MAX_APPROVAL_ID);
  if (/[\u0000-\u001f\u007f]/.test(cleaned)) {
    throw new TypeError("Approval actor contains control characters.");
  }
  return cleaned;
}

export function cleanApprovalReason(
  value: string | undefined,
  label = "Approval reason",
): string | undefined {
  return value === undefined
    ? undefined
    : cleanString(value, label, MAX_APPROVAL_REASON);
}

export function cleanApprovalTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(
      `${label} must be a non-negative safe integer timestamp.`,
    );
  }
  return value;
}

export function cleanApprovalExpiry(
  value: number | undefined,
  createdAt: number,
): number | undefined {
  if (value === undefined) return undefined;
  const cleaned = cleanApprovalTimestamp(value, "Approval expiry");
  if (cleaned <= createdAt)
    throw new TypeError(
      "Approval expiry must be later than its creation timestamp.",
    );
  return cleaned;
}

export function cleanApprovalStatus(value: ApprovalStatus): ApprovalStatus {
  if (!STATUSES.has(value)) throw new TypeError("Unsupported approval status.");
  return value;
}

export function cleanApprovalBoolean(value: boolean, label: string): boolean {
  if (typeof value !== "boolean")
    throw new TypeError(`${label} must be boolean.`);
  return value;
}

export function cleanApprovalExpectedRev(
  value: number | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError("expectedRev must be a positive safe integer.");
  }
  return value;
}

export function cleanApprovalLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_APPROVAL_LIMIT;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_APPROVAL_LIMIT) {
    throw new TypeError(
      `Approval limit must be an integer from 1 to ${MAX_APPROVAL_LIMIT}.`,
    );
  }
  return value;
}

export function cleanApprovalTimeout(
  value: number,
  label = "Approval timeout",
): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_APPROVAL_TIMEOUT_MS
  ) {
    throw new TypeError(
      `${label} must be an integer from 1 to ${MAX_APPROVAL_TIMEOUT_MS} ms.`,
    );
  }
  return value;
}

/** Validate and clone a JSON object without accepting class instances or non-JSON values. */
export function cleanApprovalInput(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned = cloneJsonObject(
    value,
    "Approval input",
    0,
    new Set(),
  ) as Record<string, unknown>;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(cleaned);
  } catch {
    throw new TypeError("Approval input must be JSON-serializable.");
  }
  if (
    serialized === undefined ||
    serialized.length > MAX_APPROVAL_INPUT_CHARS
  ) {
    throw new TypeError(
      `Approval input exceeds ${MAX_APPROVAL_INPUT_CHARS} characters.`,
    );
  }
  return cleaned;
}

/** Canonical JSON makes object key order irrelevant while retaining exact array order and values. */
export function canonicalApprovalInput(value: Record<string, unknown>): string {
  return canonicalJson(cleanApprovalInput(value));
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function cloneJsonObject(
  value: unknown,
  label: string,
  depth: number,
  ancestors: Set<object>,
): unknown {
  if (depth > 16) throw new TypeError(`${label} is nested too deeply.`);
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError(`${label} numbers must be finite.`);
    return value;
  }
  if (typeof value !== "object")
    throw new TypeError(`${label} must contain only JSON values.`);
  if (ancestors.has(value))
    throw new TypeError(`${label} must not contain cycles.`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > 1000)
        throw new TypeError(`${label} arrays are limited to 1000 items.`);
      return value.map((item, index) =>
        cloneJsonObject(item, `${label}[${index}]`, depth + 1, ancestors),
      );
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${label} must contain only plain objects.`);
    }
    const entries = Object.entries(value);
    if (entries.length > 200)
      throw new TypeError(`${label} objects are limited to 200 keys.`);
    return Object.fromEntries(
      entries.map(([key, item]) => [
        key,
        cloneJsonObject(item, `${label}.${key}`, depth + 1, ancestors),
      ]),
    );
  } finally {
    ancestors.delete(value);
  }
}

function cleanString(value: string, label: string, maximum: number): string {
  if (typeof value !== "string")
    throw new TypeError(`${label} must be a string.`);
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > maximum) {
    throw new TypeError(`${label} must contain 1 to ${maximum} characters.`);
  }
  return cleaned;
}
