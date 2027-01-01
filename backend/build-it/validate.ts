import type {Vec} from '../../src/ui/build-plan.d.ts';

export function fail(path: string, message: string): never {
  throw new Error(`Build guide ${path}: ${message}`);
}

export function fields(value: unknown, path: string, keys: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'expected object');
  const allowed = keys.split(' ');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, 'unknown field');
  }
  return value as Record<string, unknown>;
}

export function list(value: unknown, path: string, min = 0): unknown[] {
  if (!Array.isArray(value) || value.length < min) fail(path, `expected array with at least ${min} entries`);
  return value;
}

export function text(value: unknown, path: string) {
  if (typeof value !== 'string' || !value.trim()) fail(path, 'expected nonempty string');
  return value.trim();
}

export function optional(value: unknown, path: string) {
  return value === undefined ? undefined : text(value, path);
}

export function number(value: unknown, path: string, min = -Infinity, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    fail(path, `expected finite number in [${min}, ${max}]`);
  return value;
}

export function vec(value: unknown, path: string, min = -Infinity): Vec {
  const coords = list(value, path, 3);
  if (coords.length !== 3) fail(path, 'expected XYZ triple');
  return coords.map((v, i) => number(v, `${path}[${i}]`, min)) as Vec;
}

export function strings(value: unknown, path: string, ids?: ReadonlySet<string>) {
  const seen = new Set<string>();
  if (value !== undefined) list(value, path).forEach((v, i) => {
    const key = text(v, `${path}[${i}]`);
    if (ids && !ids.has(key)) fail(`${path}[${i}]`, `unknown part ${key}`);
    if (seen.has(key)) fail(`${path}[${i}]`, `duplicate ${key}`);
    seen.add(key);
  });
  return [...seen];
}
