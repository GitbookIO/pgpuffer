import { z } from "zod";
import type { Obj } from "../common";
import type { Database } from "../db";
import type { Namespace } from "../db/schema";
import { getNamespace } from "../db/storage";
import { search } from "../search";
import { distanceMetric, expression } from "./operation";

export const count = z.int().min(1).max(10_000);
export const offset = z.int().min(0).max(10_000);
const attributes = z.array(z.string());
const expressions = z.record(z.string(), expression);
const ordering = z.tuple([z.string(), z.enum(["asc", "desc"])]);
const aggregation = z.union([z.tuple([z.literal("Count")]), expression]);
const limit = z.union([
  count,
  z.strictObject({
    total: count,
    per: z.strictObject({ attributes: attributes.min(1), limit: count }).optional(),
  }),
]);

// Operators and operands are checked against the namespace schema by the
// query compiler, including for queries that won't match any documents.
const queryFields = {
  filters: expression.optional(),
  rank_by: z.union([expression, z.array(ordering).min(1).max(8)]).optional(),
  aggregate_by: z.record(z.string(), aggregation).optional(),
  group_by: z
    .array(z.union([z.string(), expressions]))
    .min(1)
    .optional(),
  include_attributes: z.union([z.boolean(), attributes]).optional(),
  exclude_attributes: attributes.optional(),
  compute_attributes: expressions.optional(),
  top_k: count.optional(),
  limit: limit.optional(),
  offset: offset.optional(),
  distance_metric: distanceMetric.optional(),
};

export const requestOptions = {
  vector_encoding: z.enum(["base64", "float"]).optional(),
  consistency: z
    .discriminatedUnion("level", [
      z.strictObject({ level: z.literal("strong") }),
      z.strictObject({
        level: z.literal("eventual"),
        max_staleness_seconds: z.int().min(0).max(3600).optional(),
      }),
    ])
    .optional(),
};

export const subquery = z
  .strictObject(queryFields)
  .refine(
    (q) => (q.rank_by === undefined) !== (q.aggregate_by === undefined),
    "Expected either rank_by or aggregate_by",
  )
  .refine(
    (q) => !q.aggregate_by || q.compute_attributes === undefined,
    "Aggregation queries cannot compute document attributes",
  );
export const queryInput = subquery.safeExtend(requestOptions);

/** Every operation reads the namespace schema, documents, and vectors from
 * the same snapshot, including all searches in a single multi-query. */
export function snapshot<T>(
  db: Database,
  name: string,
  run: (tx: Database, ns: Namespace) => Promise<T>,
) {
  return db.transaction(async (tx) => run(tx, await getNamespace(tx, name)), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

export function runQuery(db: Database, name: string, body: Obj) {
  const start = performance.now();
  return snapshot(db, name, async (tx, ns) => {
    const beginQuery = performance.now();
    const result = await search(tx, ns, body);
    return {
      ...result,
      billing: { billable_logical_bytes_queried: 0, billable_logical_bytes_returned: 0 },
      performance: {
        approx_namespace_size: ns.logical_bytes,
        cache_hit_ratio: 0,
        cache_temperature: "cold",
        exhaustive_search_count: ns.row_count,
        query_execution_ms: performance.now() - beginQuery,
        server_total_ms: performance.now() - start,
      },
    };
  });
}
