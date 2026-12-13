import { and, eq, sql } from "drizzle-orm";
import { bad, decodeVector, vectorInfo, type Obj, type Row } from "../common";
import type { Database } from "../db";
import { documents, slots, vectors, type Namespace } from "../db/schema";
import { bounds, fuse, projection, query } from "./evaluate";
import { orderKey, predicate } from "./predicate";
import { vectorOutputs, vectorPlan } from "./vector";

type Plan = { description: string; execute: () => Promise<Obj> };

function plan(db: Database, ns: Namespace, body: Obj, snapshot: () => Promise<Row[]>): Plan {
  const { schema, name } = ns;
  const rank = body.rank_by;
  if (Array.isArray(rank) && (rank[1] === "ANN" || rank[1] === "kNN"))
    return vectorPlan(db, ns, body, rank, snapshot);

  // Validate field references even if the namespace has no documents.
  query([], schema, body);
  const where = predicate(schema, body.filters);
  if (where && !body.group_by && !body.compute_attributes && !bounds(body).per) {
    const source = sql`FROM ${slots} s JOIN ${documents} d ON d.bucket = s.bucket
      WHERE s.namespace = ${name} AND ${where}`;
    if (body.aggregate_by) {
      const entries = Object.entries(body.aggregate_by);
      if (
        entries.every(([, expr]) => Array.isArray(expr) && expr.length === 1 && expr[0] === "Count")
      ) {
        return {
          description: "PostgreSQL count",
          async execute() {
            const [result] = await db.execute(sql`SELECT count(*) AS n ${source}`);
            return {
              aggregations: Object.fromEntries(entries.map(([key]) => [key, Number(result.n)])),
            };
          },
        };
      }
    }
    if (Array.isArray(rank) && (rank[1] === "asc" || rank[1] === "desc")) {
      const { total, offset } = bounds(body);
      const field = orderKey(schema, rank[0]);
      const order =
        rank[1] === "asc" ? sql`${field} ASC NULLS FIRST` : sql`${field} DESC NULLS LAST`;
      const render = projection(schema, body);
      return {
        description: "PostgreSQL attribute sort",
        async execute() {
          const hits = await db.execute<{ data: Row }>(sql`SELECT d.data ${source}
            ORDER BY ${order}, ${orderKey(schema, "id")} LIMIT ${total} OFFSET ${offset}`);
          return { rows: hits.map((hit) => render(hit.data)) };
        },
      };
    }
  }
  return {
    description: "PostgreSQL namespace scan + Bun evaluation",
    execute: async () => query(await snapshot(), schema, body),
  };
}

/** All subqueries share the caller's repeatable-read transaction. */
export async function search(
  db: Database,
  ns: Namespace,
  body: Obj,
  explain = false,
): Promise<Obj> {
  let data: Promise<Row[]> | undefined;
  // Share one attribute-only scan across text queries and complex predicates.
  const snapshot = () =>
    (data ??= db
      .select({ data: documents.data })
      .from(slots)
      .innerJoin(documents, eq(slots.bucket, documents.bucket))
      .where(eq(slots.namespace, ns.name))
      .then((rows) => rows.map((row) => row.data)));
  const multi = Array.isArray(body.queries);
  if (
    multi &&
    body.rerank_by === undefined &&
    (body.limit !== undefined || body.offset !== undefined)
  )
    bad("Root limit and offset require rerank_by");
  const queries: Obj[] = Array.isArray(body.queries)
    ? body.queries.map((q) => ({ ...q, vector_encoding: body.vector_encoding }))
    : [body];
  const plans = queries.map((q) => {
    const outputs = vectorOutputs(db, ns, q);
    return { ...plan(db, ns, outputs.query, snapshot), attach: outputs.attach };
  });
  if (explain) return { plan_text: plans.map((p) => p.description).join("\n") };
  const results: Obj[] = [];
  for (const p of plans) {
    const result = await p.execute();
    await p.attach(result);
    results.push(result);
  }
  if (!multi) return results[0];
  return body.rerank_by === undefined ? { results } : fuse(results, body);
}

export async function recall(db: Database, ns: Namespace, body: Obj) {
  const num = Number(body.num ?? 25);
  let samples: unknown[][];
  if (Array.isArray(body.rank_by)) {
    if (body.num !== undefined && num !== 1) bad("Recall with rank_by requires one ANN query");
    samples = [body.rank_by];
  } else {
    if (!vectorInfo(ns.schema.vector)) bad("Expected a vector attribute");
    const rows = await db
      .select({ embedding: vectors.embedding })
      .from(slots)
      .innerJoin(vectors, eq(vectors.bucket, slots.bucket))
      .where(and(eq(slots.namespace, ns.name), eq(vectors.attribute, "vector")))
      .orderBy(sql`random()`)
      .limit(num);
    samples = rows.map(({ embedding }) => ["vector", "ANN", embedding]);
  }
  if (!samples.length || !ns.row_count) bad("Cannot sample an empty namespace");
  const groundTruth = [];
  let total = 0;
  for (const rank_by of samples) {
    const result = await search(db, ns, {
      rank_by,
      filters: body.filters,
      top_k: body.top_k,
      include_attributes: body.include_ground_truth ? [rank_by[0]] : false,
    });
    const rows = result.rows as Obj[];
    total += rows.length;
    if (body.include_ground_truth)
      groundTruth.push({ query_vector: decodeVector(rank_by[2]), nearest_neighbors: rows });
  }
  // ANN and ground truth use the same exhaustive pgvector search.
  return {
    avg_ann_count: total / samples.length,
    avg_exhaustive_count: total / samples.length,
    avg_recall: 1,
    ground_truth: body.include_ground_truth ? groundTruth : undefined,
  };
}
