/** Returns a shallow copy of a value without the named properties. */
export function omit<T extends object, K extends PropertyKey>(
  value: T,
  ...keys: K[]
): Omit<T, K> {
  const copy = { ...value };
  for (const key of keys) Reflect.deleteProperty(copy, key);
  return copy;
}
