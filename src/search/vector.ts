import { sql, type SQL } from "drizzle-orm";
import { bad, decodeVector, vectorInfo, type Obj, type Row, type Schema } from "../common";
import type { Database } from "../db";
import { documents, slots, vectors, type Namespace } from "../db/schema";
import { compileFilter } from "../documents/filters";
import { bounds, computed, projectedFields, projection } from "./evaluate";
import { orderKey, predicate } from "./predicate";
import { attribute, scalar } from "../documents/values";

function target(schema: Schema, expr: unknown[], metric?: unknown) {
  const name = attribute(schema, expr[0]);
  const index = vectorInfo(schema[name]);
  if (!index || expr.length !== 3) bad("Expected a vector attribute and query vector");
  if (metric !== undefined && metric !== index.metric)
    bad("distance_metric differs from the namespace metric");
  const values = decodeVector(expr[2]);
  if (values.length !== index.dimensions) bad(`Expected a ${index.dimensions}-dimensional vector`);
  return { attribute: name, vector: JSON.stringify(values), metric: index.metric };
}

// Both ranking and VectorDist use the same operators. pgvector returns NaN for
// cosine distance to a zero vector, which we consistently treat as distance 1.
function distance(metric: string, value: SQL) {
  return metric === "euclidean_squared"
    ? sql`power(v.embedding <-> ${value}, 2)`
    : sql`coalesce(nullif(v.embedding <=> ${value}, 'NaN'::float8), 1)`;
}

type Snapshot = () => Promise<Row[]>;

export function vectorPlan(
  db: Database,
  ns: Namespace,
  body: Obj,
  rank: unknown[],
  snapshot: Snapshot,
) {
  const { schema } = ns;
  const { total, offset, per } = bounds(body);
  const input = target(schema, rank, body.distance_metric);
  const dist = distance(input.metric, sql`${input.vector}::vector`);
  const tie = orderKey(schema, "id");
  const project = projection(schema, body);
  const matches = compileFilter(body.filters, schema);
  const where = predicate(schema, body.filters);
  if (body.group_by !== undefined) bad("group_by requires aggregate_by");
  const groups = per?.attributes.map((key) => orderKey(schema, scalar(schema, key)));
  const extra = computed([], schema, body);
  return {
    description: "PostgreSQL exact pgvector search",
    async execute() {
      // Text and glob operators have their own tokenizer/matcher. When needed
      // they select IDs only. PostgreSQL still ranks the complete eligible set.
      let eligible = where;
      if (!eligible) {
        const ids = (await snapshot()).filter((row) => matches(row)).map((row) => row.id);
        eligible = sql`d.id IN (SELECT value FROM jsonb_array_elements(${JSON.stringify(ids)}::jsonb))`;
      }
      const candidates = sql`
        SELECT d.data, ${dist} AS dist, ${tie} AS tie
          ${
            groups
              ? sql`, row_number() OVER (PARTITION BY ${sql.join(groups, sql`, `)}
            ORDER BY ${dist}, ${tie}) AS position`
              : sql.empty()
          }
        FROM ${slots} s
        JOIN ${vectors} v ON v.bucket = s.bucket
        JOIN ${documents} d ON d.bucket = v.bucket AND d.id = v.id
        WHERE s.namespace = ${ns.name} AND v.attribute = ${input.attribute} AND ${eligible}`;
      const hits = await db.execute<{ data: Row; dist: number }>(sql`
        SELECT data, dist FROM (${candidates}) ranked
        ${per ? sql`WHERE position <= ${per.limit}` : sql.empty()}
        ORDER BY dist, tie LIMIT ${total} OFFSET ${offset}`);
      const fields = extra.length ? computed(await snapshot(), schema, body) : [];
      return {
        rows: hits.map(({ data, dist }) => {
          const row = project(data, dist);
          for (const { name, compute } of fields) row[name] = compute(data);
          return row;
        }),
      };
    },
  };
}

// A VectorDist expression may accompany any ranking, even a text query.
// Defer these calculations and vector projections until we know the page IDs.
export function vectorOutputs(db: Database, ns: Namespace, body: Obj) {
  const expressions = Object.entries((body.compute_attributes ?? {}) as Obj);
  if (expressions.length > 256) bad("Too many computed attributes");
  const distances = new Map<string, SQL>();
  const rest: Obj = Object.create(null);
  for (const [name, expr] of expressions) {
    if (!Array.isArray(expr) || expr[1] !== "VectorDist") {
      rest[name] = expr;
      continue;
    }
    if (!name || name === "id" || name.startsWith("$") || Object.hasOwn(Object.prototype, name))
      bad("Invalid computed attribute name");
    const input = target(ns.schema, expr);
    // FILTER prevents evaluating a differently dimensioned vector field.
    distances.set(
      name,
      sql`max(${distance(input.metric, sql`${input.vector}::vector`)})
      FILTER (WHERE v.attribute = ${input.attribute})`,
    );
  }
  const query = distances.size
    ? { ...body, compute_attributes: Object.keys(rest).length ? rest : undefined }
    : body;
  // Computed attributes take precedence over a projection with the same name.
  const requested = projectedFields(ns.schema, body).filter(
    (name) => vectorInfo(ns.schema[name]) && !Object.hasOwn(rest, name) && !distances.has(name),
  );
  const render = projection(ns.schema, {
    include_attributes: requested,
    vector_encoding: body.vector_encoding,
  });
  return {
    query,
    async attach(result: Obj) {
      if (
        (!requested.length && !distances.size) ||
        !Array.isArray(result.rows) ||
        !result.rows.length
      )
        return;
      const byId = new Map(result.rows.map((row: Row) => [row.id, row]));
      const values = requested.length
        ? sql`jsonb_object_agg(v.attribute,v.embedding::text::jsonb)
            FILTER (WHERE v.attribute IN (SELECT value FROM jsonb_array_elements_text(${JSON.stringify(requested)}::jsonb)))`
        : sql`NULL`;
      const scores = distances.size
        ? sql`to_jsonb(ARRAY[${sql.join([...distances.values()], sql`,`)}])`
        : sql`NULL`;
      const rows = await db.execute<{
        id: Row["id"];
        embeddings: Record<string, number[]> | null;
        scores: number[];
      }>(sql`
        SELECT v.id, ${values} AS embeddings, ${scores} AS scores
        FROM ${slots} s JOIN ${vectors} v ON v.bucket=s.bucket
        WHERE s.namespace=${ns.name} AND v.id IN (
          SELECT value FROM jsonb_array_elements(${JSON.stringify([...byId.keys()])}::jsonb)
        ) GROUP BY v.id`);
      for (const { id, embeddings, scores } of rows) {
        const row = byId.get(id)!;
        if (embeddings) Object.assign(row, render({ id, ...embeddings }));
        let i = 0;
        for (const name of distances.keys()) row[name] = scores[i++];
      }
    },
  };
}
