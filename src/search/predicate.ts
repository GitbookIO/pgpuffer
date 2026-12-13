import { sql, type SQL } from "drizzle-orm";
import type { Schema } from "../common";

function attribute(key: string) {
  return key === "id" ? sql`d.id` : sql`COALESCE(d.data -> ${key}::text, 'null'::jsonb)`;
}

// Only push down predicates with equivalent JSONB semantics. Query validation
// has already run, including type checks. All names and values are parameters.
export function predicate(schema: Schema, expr: unknown): SQL | undefined {
  if (expr === undefined) return sql`true`;
  if (!Array.isArray(expr)) return;
  const [name, op, value] = expr;
  if (expr.length === 2) {
    if (name === "Not") {
      const inner = predicate(schema, op);
      return inner && sql`NOT (${inner})`;
    }
    if (op.length > 32) return;
    let group = name === "And" ? sql`true` : sql`false`;
    for (const child of op) {
      const inner = predicate(schema, child);
      if (!inner) return;
      group = name === "And" ? sql`(${group} AND ${inner})` : sql`(${group} OR ${inner})`;
    }
    return group;
  }
  const type = schema[name]?.type;
  if (!type) return;
  const left = attribute(name);
  if (["[]string", "[]int", "[]uint", "[]float", "[]bool"].includes(type)) {
    // Keep permission checks over tag lists in PostgreSQL during vector search.
    // A JSON null does not contain any array, including an empty one.
    if (op === "Contains" || op === "NotContains") {
      const match = sql`${left} @> ${JSON.stringify([value])}::text::jsonb`;
      return op === "Contains" ? match : sql`NOT (${match})`;
    }
    if (op === "ContainsAny" || op === "NotContainsAny") {
      const match = sql`EXISTS (
        SELECT FROM jsonb_array_elements(${JSON.stringify(value)}::text::jsonb) item
        WHERE ${left} @> jsonb_build_array(item.value)
      )`;
      return op === "ContainsAny" ? match : sql`NOT (${match})`;
    }
    return;
  }
  if (!["string", "int", "uint", "float", "bool"].includes(type)) return;
  const right = sql`${JSON.stringify(value)}::text::jsonb`;
  if (op === "Eq") return sql`${left} = ${right}`;
  if (op === "NotEq") return sql`${left} <> ${right}`;
  if (op === "In") return sql`${left} IN (SELECT value FROM jsonb_array_elements(${right}))`;
  if (op === "NotIn") return sql`${left} NOT IN (SELECT value FROM jsonb_array_elements(${right}))`;
  // Use byte ordering for strings irrespective of the database locale.
  if (type === "string" && value !== null) {
    const key = sql`(d.data ->> ${name}::text) COLLATE "C"`;
    if (op === "Gt") return sql`COALESCE(${key} > ${value}, false)`;
    if (op === "Gte") return sql`COALESCE(${key} >= ${value}, false)`;
    if (op === "Lt") return sql`COALESCE(${key} < ${value}, true)`;
    if (op === "Lte") return sql`COALESCE(${key} <= ${value}, true)`;
    return;
  }
  if (op === "Gt") return sql`${left} > ${right}`;
  if (op === "Gte") return sql`${left} >= ${right}`;
  if (op === "Lt") return sql`${left} < ${right}`;
  if (op === "Lte") return sql`${left} <= ${right}`;
}

export function orderKey(schema: Schema, name: string) {
  return ["string", "uuid", "datetime"].includes(schema[name].type)
    ? sql`(d.data ->> ${name}::text) COLLATE "C"`
    : attribute(name);
}
