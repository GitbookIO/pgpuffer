import { z } from "zod";
import { bad } from "../common";
import type { Database } from "../db";
import { cloneNamespace, getNamespace } from "../db/storage";
import { withWrite, writeResponse } from "./mutation";
import { namespaceName } from "./operation";

export const sourceSpec = z.union([
  namespaceName,
  z.strictObject({ source_namespace: namespaceName }),
]);
export const cloneBody = z.strictObject({ create_namespace: z.boolean().optional() });

export async function clone(
  db: Database,
  name: string,
  spec: z.infer<typeof sourceSpec>,
  create: boolean | undefined,
  mode: "branch" | "copy",
) {
  const start = performance.now();
  const source = typeof spec === "string" ? spec : spec.source_namespace;
  if (source === name) bad("Source and destination must differ");
  const response = await withWrite(db, name, { source, create }, async (tx) => {
    const parent = await getNamespace(tx, source);
    await cloneNamespace(tx, parent, name, mode === "branch");
    return {
      status: "OK",
      message: mode === "branch" ? "Namespace branched" : "Namespace copied",
      rows_affected: parent.row_count,
      rows_upserted: parent.row_count,
    };
  });
  return writeResponse(response, start);
}
