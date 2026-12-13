import { bad, checkKeys, object, vectorInfo, type Obj, type Row, type Schema } from "../common";
import { compileFilter } from "../documents/filters";
import { aggregate } from "./aggregate";
import { highlight } from "./highlight";
import { scorer } from "./rank";
import { attribute, compare, scalar } from "../documents/values";

function strings(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    bad(`Expected a list of attributes for ${label}`);
  }
  return value;
}

function integer(value: unknown, label: string, min = 1, max = 10000): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    bad(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function bounds(body: Obj) {
  if (body.top_k !== undefined && body.limit !== undefined)
    bad("Cannot specify both limit and top_k");
  const defaultLimit = body.aggregate_by !== undefined || body.rerank_by !== undefined ? 10000 : 10;
  const limit =
    body.limit === undefined || typeof body.limit === "number"
      ? {
          total: body.limit ?? (body.top_k === undefined ? defaultLimit : body.top_k),
          per: undefined,
        }
      : object(body.limit, "limit");
  checkKeys(limit, ["total", "per"]);
  const total = integer(limit.total, "limit.total");
  const offset = integer(body.offset === undefined ? 0 : body.offset, "offset", 0);
  if (offset + total > 10000) bad("limit + offset cannot exceed 10000");
  if (limit.per === undefined) return { total, offset };
  const per = object(limit.per, "limit.per");
  checkKeys(per, ["attributes", "limit"]);
  const attributes = strings(per.attributes, "limit.per.attributes");
  if (!attributes.length) bad("Expected at least one limit.per attribute");
  return { total, offset, per: { attributes, limit: integer(per.limit, "limit.per.limit") } };
}

export function projectedFields(schema: Schema, body: Obj) {
  const { include_attributes: include, exclude_attributes: exclude } = body;
  if (include !== undefined && exclude !== undefined)
    bad("Cannot specify both include_attributes and exclude_attributes");
  if (exclude !== undefined || include === true) {
    const excluded = new Set(exclude === undefined ? [] : strings(exclude, "exclude_attributes"));
    return Object.keys(schema).filter((name) => !excluded.has(name));
  }
  if (include === undefined || include === false) return [];
  return strings(include, "include_attributes").map((name) => attribute(schema, name));
}

export function projection(schema: Schema, body: Obj) {
  const fields = projectedFields(schema, body);
  const encoded = new Set(
    body.vector_encoding === "base64" ? fields.filter((key) => vectorInfo(schema[key])) : [],
  );
  return (row: Row, dist?: number): Obj => {
    const result: Obj = { id: row.id };
    if (dist !== undefined) result.$dist = dist;
    for (const key of fields) {
      const value = row[key];
      if (value === undefined) continue;
      if (encoded.has(key) && Array.isArray(value)) {
        const bytes = Buffer.alloc(value.length * 4);
        for (let i = 0; i < value.length; i++) bytes.writeFloatLE(value[i], i * 4);
        result[key] = bytes.toString("base64");
      } else {
        result[key] = value;
      }
    }
    return result;
  };
}

export function computed(rows: Row[], schema: Schema, body: Obj) {
  if (body.compute_attributes === undefined) return [];
  const entries = Object.entries(object(body.compute_attributes, "compute_attributes"));
  if (entries.length > 256) bad("Too many computed attributes");
  return entries.map(([name, expr]) => {
    if (!name || name === "id" || name.startsWith("$") || Object.hasOwn(Object.prototype, name)) {
      bad("Invalid computed attribute name");
    }
    if (!Array.isArray(expr)) bad("Invalid computed attribute expression");
    const compute =
      expr[0] === "Highlight" ? highlight(schema, expr, body.rank_by) : scorer(rows, schema, expr);
    return { name, compute };
  });
}

type Hit = { row: Row; dist?: number };

function rank(rows: Row[], corpus: Row[], schema: Schema, body: Obj): Hit[] {
  const expr = body.rank_by;
  if (!Array.isArray(expr) || !expr.length) bad("Expected a rank_by expression or aggregate_by");
  if (Array.isArray(expr[0]) || expr[1] === "asc" || expr[1] === "desc") {
    const fields = Array.isArray(expr[0]) ? expr : [expr];
    if (fields.length > 8) bad("Can only order by up to 8 attributes");
    const terms = fields.map((field) => {
      if (!Array.isArray(field) || field.length !== 2 || !["asc", "desc"].includes(field[1])) {
        bad("Invalid sort expression");
      }
      const key = scalar(schema, field[0]);
      if (schema[key].filterable === false) bad(`Cannot sort by non-filterable attribute '${key}'`);
      return { key, direction: field[1] === "asc" ? 1 : -1 };
    });
    return rows
      .sort((a, b) => {
        for (const { key, direction } of terms) {
          const order = compare(a[key], b[key]);
          if (order) return direction * order;
        }
        return compare(a.id, b.id);
      })
      .map((row) => ({ row }));
  }
  const score = scorer(corpus, schema, expr);
  return rows
    .map((row) => ({ row, dist: score(row) }))
    .filter((hit) => hit.dist > 0)
    .sort((a, b) => b.dist - a.dist || compare(a.row.id, b.row.id));
}

export function query(rows: Row[], schema: Schema, body: Obj): Obj {
  const { total, offset, per } = bounds(body);
  const output = projection(schema, body);
  const matches = compileFilter(body.filters, schema);
  const filtered = rows.filter((row) => matches(row));
  if (body.aggregate_by !== undefined) {
    if (
      body.rank_by !== undefined ||
      body.include_attributes !== undefined ||
      body.exclude_attributes !== undefined ||
      body.compute_attributes !== undefined ||
      per
    )
      bad("Aggregation queries cannot rank, project, or diversify documents");
    return aggregate(filtered, schema, body, offset, total);
  }
  if (body.group_by !== undefined) bad("group_by requires aggregate_by");

  // Filters constrain which documents are eligible, but BM25 document
  // frequencies and average field lengths describe the whole namespace.
  const attributes = computed(rows, schema, body);
  const hits = rank(filtered, rows, schema, body);
  const counts = new Map<string, number>();
  if (per) for (const key of per.attributes) scalar(schema, key);

  let skipped = 0;
  const page: Obj[] = [];
  for (const { row, dist } of hits) {
    if (per) {
      const key = JSON.stringify(per.attributes.map((k) => row[k]));
      const seen = counts.get(key) ?? 0;
      if (seen >= per.limit) continue;
      counts.set(key, seen + 1);
    }
    if (skipped++ < offset) continue;
    const result = output(row, dist);
    for (const { name, compute } of attributes) result[name] = compute(row);
    page.push(result);
    if (page.length === total) break;
  }
  return { rows: page };
}

export function fuse(results: Obj[], body: Obj): Obj {
  const expr = body.rerank_by;
  if (!Array.isArray(expr) || expr[0] !== "RRF" || expr.length > 2 || results.length < 2) {
    bad("Expected RRF reranking on at least two queries");
  }
  const options = expr.length === 2 ? object(expr[1], "RRF options") : {};
  checkKeys(options, ["rank_constant", "weights"]);
  const { weights = results.map(() => 1), rank_constant = 60 } = options;
  const constant = integer(rank_constant, "rank_constant", 1, Number.MAX_SAFE_INTEGER);
  if (
    !Array.isArray(weights) ||
    weights.length !== results.length ||
    !weights.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
  ) {
    bad("RRF requires one positive weight per query");
  }
  if (body.offset !== undefined && body.limit === undefined) bad("RRF offset requires a limit");
  const { total, offset, per } = bounds(body);
  if (per) bad("RRF only accepts a total limit");
  const byID = new Map<Row["id"], Row & { $dist: number }>();
  for (const [index, result] of results.entries()) {
    if (!Array.isArray(result.rows)) bad("RRF cannot rerank aggregations");
    for (const [i, row] of result.rows.entries()) {
      const previous = byID.get(row.id);
      const score = (previous?.$dist ?? 0) + weights[index] / (constant + i + 1);
      byID.set(row.id, { ...previous, ...row, $dist: score });
    }
  }
  const rows = [...byID.values()].sort((a, b) => b.$dist - a.$dist || compare(a.id, b.id));
  return { results: [{ rows: rows.slice(offset, offset + total) }] };
}
