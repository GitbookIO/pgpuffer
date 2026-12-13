import { z } from "zod";
import { named, operation } from "./operation";
import { count, offset, requestOptions, runQuery, subquery } from "./search";

const rrf = z.literal("RRF");
const params = z.strictObject({
  rank_constant: z.int().positive().optional(),
  weights: z.array(z.number().positive()).optional(),
});

export const multiQueryInput = z.strictObject({
  ...requestOptions,
  queries: z.array(subquery).min(1).max(16),
  rerank_by: z.union([z.tuple([rrf]), z.tuple([rrf, params])]).optional(),
  limit: z.union([count, z.strictObject({ total: count })]).optional(),
  offset: offset.optional(),
});

export const multiQuery = operation(named.extend({ body: multiQueryInput }), (db, { name, body }) =>
  runQuery(db, name, body),
);
