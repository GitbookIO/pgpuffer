import { z } from "zod";
import { applyWrite, namespaceSchema, writeResponse } from "./mutation";
import { distanceMetric, expression, named, operation } from "./operation";

// Attribute types (including vectors) depend on the target schema. The write
// plan validates those values against the locked namespace snapshot.
const id = z.union([z.string(), z.int().nonnegative()]);
const rows = z.array(z.looseObject({ id }));
const columns = z.object({ id: z.array(id) }).catchall(z.array(z.unknown()));
const body = z.strictObject({
  create_namespace: z.boolean().optional(),
  schema: namespaceSchema.optional(),
  distance_metric: distanceMetric.optional(),
  upsert_rows: rows.optional(),
  upsert_columns: columns.optional(),
  upsert_condition: expression.optional(),
  patch_rows: rows.optional(),
  patch_columns: columns.optional(),
  patch_condition: expression.optional(),
  deletes: z.array(id).optional(),
  delete_condition: expression.optional(),
  delete_by_filter: expression.optional(),
  delete_by_filter_allow_partial: z.boolean().optional(),
  patch_by_filter: z
    .strictObject({ filters: expression, patch: z.record(z.string(), z.unknown()) })
    .optional(),
  patch_by_filter_allow_partial: z.boolean().optional(),
  return_affected_ids: z.boolean().optional(),
  disable_backpressure: z.boolean().optional(),
});

export const write = operation(named.extend({ body }), async (db, { name, body }) => {
  const start = performance.now();
  const { create_namespace, ...input } = body;
  const change = await applyWrite(db, name, input, create_namespace);
  return writeResponse(change.response, start);
});
