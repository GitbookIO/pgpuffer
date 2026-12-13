import { z } from "zod";
import { ApiError, bad, type Obj } from "../common";
import type { Database } from "../db";
import type { Namespace } from "../db/schema";
import { findNamespace, loadForWrite, lockNames, persist } from "../db/storage";
import { prepareWrite } from "../documents/write";
import { distanceMetric } from "./operation";

const field = z.strictObject({
  type: z.string().optional(),
  ann: z
    .union([z.boolean(), z.strictObject({ distance_metric: distanceMetric.optional() })])
    .optional(),
  filterable: z.boolean().optional(),
  full_text_search: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
  glob: z.boolean().optional(),
  fuzzy: z.boolean().optional(),
  regex: z.boolean().optional(),
});

export const namespaceSchema = z.record(z.string(), z.union([z.string(), field]));

// Lock before checking existence or read-only status. This covers concurrent
// first writes and locks the source and destination together for clones.
export function withWrite<T>(
  db: Database,
  name: string,
  options: { source?: string; create?: boolean },
  run: (tx: Database, ns?: Namespace) => Promise<T>,
) {
  return db.transaction(
    async (tx) => {
      await lockNames(tx, options.source ? [name, options.source] : [name]);
      const ns = await findNamespace(tx, name);
      if (!ns && options.create === false) throw new ApiError(404, "Namespace does not exist");
      if (ns?.read_only) throw new ApiError(403, "Namespace is read-only");
      return run(tx, ns);
    },
    { isolationLevel: "read committed" },
  );
}

export async function applyWrite(db: Database, name: string, input: Obj, create?: boolean) {
  const plan = prepareWrite(create && !Object.keys(input).length ? { schema: {} } : input);
  return withWrite(db, name, { create }, async (tx, ns) => {
    if (!ns && !create && !input.upsert_rows && !input.upsert_columns) {
      throw new ApiError(404, "Namespace does not exist");
    }
    const rows = ns ? await loadForWrite(tx, name, plan.ids) : [];
    const change = plan.apply(
      rows.map((row) => row.data),
      ns?.schema ?? {},
    );
    if (!ns && !change.upserts.length) {
      if (!create) bad("Creating an empty namespace requires create_namespace");
      if (!change.schema.id) bad("Creating an empty namespace requires an id type");
    }
    await persist(tx, name, ns, rows, change);
    return change;
  });
}

export function writeResponse(response: Obj, start: number) {
  return {
    ...response,
    billing: { billable_logical_bytes_written: 0 },
    performance: { server_total_ms: performance.now() - start },
  };
}
