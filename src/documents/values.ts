import { bad, type Schema } from "../common";

export function attribute(schema: Schema, name: unknown): string {
  if (typeof name !== "string" || !Object.hasOwn(schema, name)) {
    bad(`Unknown attribute '${typeof name === "string" ? name : ""}'`);
  }
  return name;
}

export function scalar(schema: Schema, name: unknown): string {
  const key = attribute(schema, name);
  const { type } = schema[key];
  if (type.startsWith("[") || type.startsWith("{") || type === "bytes") {
    bad(`Expected a scalar attribute, got '${key}'`);
  }
  return key;
}

export function numeric(schema: Schema, name: unknown): string {
  const key = attribute(schema, name);
  if (!["int", "uint", "float"].includes(schema[key].type)) {
    bad(`Expected a numeric attribute, got '${key}'`);
  }
  return key;
}

// Missing and explicit nulls sort together, before non-null values in ascending order.
export function compare(a: unknown, b: unknown): number {
  if (a == null || b == null) return Number(a != null) - Number(b != null);
  // JS compares UTF-16 code units. For supplementary characters use the
  // same UTF-8 byte order as PostgreSQL's C collation instead.
  if (
    typeof a === "string" &&
    typeof b === "string" &&
    (/[\uD800-\uDBFF]/.test(a) || /[\uD800-\uDBFF]/.test(b))
  ) {
    return Buffer.compare(Buffer.from(a), Buffer.from(b));
  }
  return a < b ? -1 : a > b ? 1 : 0;
}
