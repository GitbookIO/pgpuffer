import type { Namespace } from "../db/schema";
import { getNamespace } from "../db/storage";
import { named, operation } from "./operation";

export function metadataResponse(ns: Namespace) {
  return {
    schema: ns.schema,
    approx_row_count: ns.row_count,
    approx_logical_bytes: ns.logical_bytes,
    created_at: ns.created_at,
    updated_at: ns.updated_at,
    last_write_at: ns.last_write_at,
    encryption: { mode: "default" },
    index: { status: "up-to-date" },
    read_only: ns.read_only || undefined,
  };
}

export const metadata = operation(named, async (db, { name }) =>
  metadataResponse(await getNamespace(db, name)),
);
