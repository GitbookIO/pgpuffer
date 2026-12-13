import { bad, checkKeys, object, type Row, type Schema } from "../common";
import { compileFilter } from "../documents/filters";
import { scalar as normalize } from "../documents/schema";
import { compileTextQuery, tokenize } from "../documents/text";
import { attribute, numeric } from "../documents/values";

export type Score = (row: Row) => number;

function bm25(rows: Row[], schema: Schema, expr: unknown[]): Score {
  const name = attribute(schema, expr[0]);
  const field = schema[name];
  if (!field.full_text_search) bad(`Enable full_text_search on '${name}' to use BM25`);
  if (expr.length < 3 || expr.length > 4) bad("Invalid BM25 arguments");
  const config =
    field.full_text_search === true ? {} : object(field.full_text_search, "full_text_search");
  const k1 = Number(config.k1 ?? 1.2),
    b = Number(config.b ?? 0.75),
    k3 = Number(config.k3 ?? 8);
  const { tokens, prefix } = compileTextQuery(expr[2], field, expr[3]);
  if (!tokens.length) bad(`passed empty BM25 query for field '${name}'`);
  const terms = new Map<string, { count: number; hits: Map<Row, number> }>();
  for (const token of prefix ? tokens.slice(0, -1) : tokens) {
    const term = terms.get(token);
    if (term) term.count++;
    else terms.set(token, { count: 1, hits: new Map() });
  }

  // Keep frequencies only for terms in this query. Prefix matches have a fixed
  // contribution of one, irrespective of how often the prefix occurred.
  const scores = new Map<Row, number>();
  const lengths = new Map<Row, number>();
  let total = 0;
  for (const row of rows) {
    const words = tokenize(row[name], field);
    total += words.length;
    lengths.set(row, words.length);
    for (const word of words) {
      if (prefix && word.startsWith(prefix)) scores.set(row, 1);
      const term = terms.get(word);
      if (term) term.hits.set(row, 1 + (term.hits.get(row) ?? 0));
    }
  }
  const avg = total / rows.length || 1;
  for (const { count, hits } of terms.values()) {
    const idf = Math.log1p((rows.length - hits.size + 0.5) / (hits.size + 0.5));
    const weight = (idf * (k3 + 1) * count) / (k3 + count);
    for (const [row, tf] of hits) {
      const norm = 1 - b + (b * lengths.get(row)!) / avg;
      const score = (weight * (k1 + 1) * tf) / (tf + k1 * norm);
      scores.set(row, (scores.get(row) ?? 0) + score);
    }
  }
  return (row) => scores.get(row) ?? 0;
}

const durations: Record<string, number> = {
  s: 1000,
  m: 60000,
  h: 3600000,
  d: 86400000,
  w: 604800000,
};

function midpoint(value: unknown): number {
  if (typeof value === "number" && value > 0) return value;
  const parts = typeof value === "string" && /^(\d+(?:\.\d+)?)([smhdw])$/.exec(value);
  if (parts && Number(parts[1]) > 0) return Number(parts[1]) * durations[parts[2]];
  bad("Expected a positive midpoint");
}

// Compile once per ranking expression, including when there are no candidates.
// Filters can be used as numeric expressions, contributing 0 or 1 to the score.
export function scorer(rows: Row[], schema: Schema, expr: unknown, depth = 0): Score {
  if (depth > 32) bad("Ranking expression is too deeply nested");
  if (typeof expr === "number" && Number.isFinite(expr) && expr >= 0) return () => expr;
  if (!Array.isArray(expr) || !expr.length) bad("Expected a ranking expression");
  const [op, left, right] = expr;
  const child = (value: unknown) => scorer(rows, schema, value, depth + 1);
  if (left === "BM25") return bm25(rows, schema, expr);
  if (op === "Sum" || op === "Max") {
    if (expr.length !== 2 || !Array.isArray(left) || !left.length)
      bad(`Expected a list of scores for ${op}`);
    const terms = left.map(child);
    if (op === "Sum") return (row) => terms.reduce((n, f) => n + f(row), 0);
    return (row) => terms.reduce((n, f) => Math.max(n, f(row)), 0);
  }
  if (op === "Product") {
    if (expr.length !== 3 || (typeof left !== "number" && typeof right !== "number")) {
      bad("Product expects a non-negative weight and a score");
    }
    const a = child(left),
      b = child(right);
    return (row) => a(row) * b(row);
  }
  if (op === "Attribute" && expr.length === 2) {
    const key = numeric(schema, left);
    return (row) => Number(row[key] ?? 0);
  }
  if ((op === "Saturate" || op === "Decay") && expr.length === 3) {
    const options = object(right, op);
    checkKeys(options, ["midpoint", "exponent"]);
    const mid = midpoint(options.midpoint);
    const exponent = options.exponent ?? 1;
    if (typeof exponent !== "number" || !(exponent > 0)) bad("Expected a positive exponent");
    const inner = child(left);
    return (row) => {
      const ratio = Math.max(0, inner(row)) / mid;
      return 1 / (1 + ratio ** (op === "Decay" ? exponent : -exponent));
    };
  }
  if (op === "Dist" && expr.length === 3) {
    if (
      Array.isArray(left) &&
      left[0] === "Attribute" &&
      left.length === 2 &&
      typeof right === "string"
    ) {
      const key = attribute(schema, left[1]);
      if (schema[key].type !== "datetime") bad("Expected a datetime attribute");
      const origin = Date.parse(String(normalize(key, right, "datetime")));
      return (row) =>
        row[key] == null ? Infinity : Math.abs(Date.parse(String(row[key])) - origin);
    }
    if (typeof right !== "number") bad("Expected a numeric origin");
    const value = child(left);
    return (row) => Math.abs(value(row) - right);
  }
  const matches = compileFilter(expr, schema);
  return (row) => Number(matches(row));
}
