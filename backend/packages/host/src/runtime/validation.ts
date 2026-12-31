export type HostParams = Record<string, unknown>;

export function assertParams(value: unknown): asserts value is HostParams {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Host RPC params must be an object.");
  }
}

export function requiredString(params: HostParams, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(key + " must be a non-empty string.");
  }
  return value;
}

export function requiredText(params: HostParams, key: string): string {
  const value = params[key];
  if (typeof value !== "string")
    throw new TypeError(key + " must be a string.");
  return value;
}

export function optionalString(
  params: HostParams,
  key: string,
): string | undefined {
  const value = params[key];
  if (value !== undefined && typeof value !== "string") {
    throw new TypeError(key + " must be a string when supplied.");
  }
  return value as string | undefined;
}

export function optionalNullableString(
  params: HostParams,
  key: string,
): string | null | undefined {
  const value = params[key];
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new TypeError(key + " must be a string or null when supplied.");
  }
  return value as string | null | undefined;
}

export function optionalBoolean(
  params: HostParams,
  key: string,
): boolean | undefined {
  const value = params[key];
  if (value !== undefined && typeof value !== "boolean") {
    throw new TypeError(key + " must be boolean when supplied.");
  }
  return value as boolean | undefined;
}

export function requiredBoolean(params: HostParams, key: string): boolean {
  const value = params[key];
  if (typeof value !== "boolean")
    throw new TypeError(key + " must be boolean.");
  return value;
}

interface IntegerOptions {
  min?: number;
  max?: number;
}

export function optionalInteger(
  params: HostParams,
  key: string,
  options: IntegerOptions = {},
): number | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  const min = options.min ?? 0;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    (options.max !== undefined && value > options.max)
  ) {
    const range =
      options.max === undefined
        ? "at least " + min
        : "between " + min + " and " + options.max;
    throw new RangeError(key + " must be a safe integer " + range + ".");
  }
  return value;
}

export function requiredInteger(
  params: HostParams,
  key: string,
  options: IntegerOptions = {},
): number {
  if (params[key] === undefined) throw new TypeError(key + " is required.");
  return optionalInteger(params, key, options)!;
}

export function requiredRecord(
  params: HostParams,
  key: string,
): Record<string, unknown> {
  const value = params[key];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(key + " must be an object.");
  }
  return value as Record<string, unknown>;
}

export function optionalRecord(
  params: HostParams,
  key: string,
): Record<string, unknown> | undefined {
  if (params[key] === undefined) return undefined;
  return requiredRecord(params, key);
}

export function optionalNullableRecord(
  params: HostParams,
  key: string,
): Record<string, unknown> | null | undefined {
  if (params[key] === null) return null;
  return optionalRecord(params, key);
}

export function optionalArray(
  params: HostParams,
  key: string,
): unknown[] | undefined {
  const value = params[key];
  if (value !== undefined && !Array.isArray(value)) {
    throw new TypeError(key + " must be an array when supplied.");
  }
  return value as unknown[] | undefined;
}

export function optionalEnum<T extends string>(
  params: HostParams,
  key: string,
  values: readonly T[],
): T | undefined {
  const value = optionalString(params, key);
  if (value !== undefined && !values.includes(value as T)) {
    throw new TypeError(key + " must be one of: " + values.join(", ") + ".");
  }
  return value as T | undefined;
}

export function asInput<T>(params: HostParams): T {
  return params as unknown as T;
}
