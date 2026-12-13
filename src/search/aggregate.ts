import { bad, object, vectorInfo, type Obj, type Row, type Schema } from "../common";
import { attribute, compare, numeric, scalar } from "../documents/values";

type Aggregate = (rows: Row[]) => unknown;

function reducer(schema: Schema, expr: unknown): Aggregate {
  if (!Array.isArray(expr)) bad("Expected an aggregation expression");
  const [op, name, quantile] = expr;
  if (op === "Count" && expr.length === 1) return (rows) => rows.length;
  if (expr.length !== (op === "ApproxPercentile" ? 3 : 2)) bad("Invalid aggregate arguments");
  if (op === "Count") {
    const key = attribute(schema, name);
    // Dense vectors are required for every row and live outside the JSON document.
    if (vectorInfo(schema[key])) return (rows) => rows.length;
    return (rows) => rows.reduce((count, row) => count + Number(row[key] != null), 0);
  }
  if (op === "Min" || op === "Max") {
    const key = scalar(schema, name);
    const direction = op === "Min" ? -1 : 1;
    return (rows) => {
      let best: unknown;
      for (const row of rows) {
        const value = row[key];
        if (value != null && (best === undefined || compare(value, best) === direction))
          best = value;
      }
      return best;
    };
  }
  const key = numeric(schema, name);
  if (op === "ApproxPercentile") {
    if (typeof quantile !== "number" || !(quantile >= 0 && quantile <= 1)) {
      bad("ApproxPercentile requires a quantile between 0 and 1");
    }
    // We have the values in memory, so use the exact sample quantile.
    return (rows) => {
      const values = rows.map((row) => row[key]).filter((v): v is number => typeof v === "number");
      if (!values.length) return undefined;
      values.sort((a, b) => a - b);
      const position = quantile * (values.length - 1);
      const left = values[Math.floor(position)],
        right = values[Math.ceil(position)];
      return left + (right - left) * (position % 1);
    };
  }
  if (op !== "Sum" && op !== "Avg") bad("Unsupported aggregate function");
  return (rows) => {
    let count = 0,
      sum = 0;
    for (const row of rows) {
      const value = row[key];
      if (typeof value !== "number") continue;
      sum += value;
      count++;
    }
    if (op === "Sum") return sum;
    return count ? sum / count : undefined;
  };
}

function groupKey(schema: Schema, expr: unknown) {
  if (typeof expr === "string") {
    return { key: scalar(schema, expr), label: expr, explode: false };
  }
  const entries = Object.entries(object(expr, "group_by expression"));
  if (entries.length !== 1) bad("Expected one labeled group_by expression");
  const [label, fn] = entries[0];
  if (!Array.isArray(fn) || fn.length !== 2 || fn[0] !== "ForEachUnique") {
    bad("Expected a ForEachUnique expression");
  }
  const key = attribute(schema, fn[1]);
  if (!schema[key].type.startsWith("[]")) bad("ForEachUnique requires an array");
  return { key, label, explode: true };
}

export function aggregate(
  rows: Row[],
  schema: Schema,
  body: Obj,
  offset: number,
  total: number,
): Obj {
  const entries = Object.entries(object(body.aggregate_by, "aggregate_by"));
  if (!entries.length || entries.length > 8) bad("Expected between 1 and 8 aggregations");
  const reducers = entries.map(([name, expr]) => [name, reducer(schema, expr)] as const);
  function summarize(members: Row[]) {
    const result: Obj = Object.create(null);
    for (const [name, reduce] of reducers) {
      const value = reduce(members);
      if (value !== undefined) result[name] = value;
    }
    return result;
  }

  if (body.group_by === undefined) {
    if (body.offset !== undefined) bad("offset requires group_by in aggregation queries");
    return { aggregations: summarize(rows) };
  }
  if (!Array.isArray(body.group_by) || !body.group_by.length) bad("Expected a non-empty group_by");
  const fields = body.group_by.map((expr) => groupKey(schema, expr));
  const names = new Set([...entries.map(([key]) => key), ...fields.map((f) => f.label)]);
  if (names.size !== fields.length + entries.length) bad("Duplicate group or aggregation label");
  if (fields.filter((f) => f.explode).length > 1) bad("Only one ForEachUnique group is supported");

  const explode = fields.find((f) => f.explode);
  const groups = new Map<string, { key: Obj; members: Row[] }>();
  for (const row of rows) {
    const values = explode ? new Set(row[explode.key] as unknown[] | null) : [null];
    for (const value of values) {
      const tuple = fields.map((f) => (f.explode ? value : (row[f.key] ?? null)));
      const encoded = JSON.stringify(tuple);
      let group = groups.get(encoded);
      if (!group) {
        const key = Object.fromEntries(fields.map((f, i) => [f.label, tuple[i]]));
        group = { key, members: [] };
        groups.set(encoded, group);
      }
      group.members.push(row);
    }
  }

  const page = [...groups.values()]
    .sort((a, b) => {
      for (const { label } of fields) {
        const order = compare(a.key[label], b.key[label]);
        if (order) return order;
      }
      return 0;
    })
    .slice(offset, offset + total);
  return {
    aggregation_groups: page.map(({ key, members }) => ({ ...key, ...summarize(members) })),
  };
}
