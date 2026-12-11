/**
 * Read a member of a Workers binding for a test Proxy that overrides only some members. Methods stay bound to the
 * real binding: D1 databases and statements keep private fields, and R2 checks `this`, so a method called on the
 * Proxy itself throws.
 */
export function bindingMember(target: object, property: PropertyKey): unknown {
  const value: unknown = Reflect.get(target, property, target);
  return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
}
