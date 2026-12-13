import { and, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { namespaces } from "../db/schema";
import { namespaceName, operation, parameters } from "./operation";

// Reject malformed or noncanonical cursors instead of silently restarting a page.
const cursor = z
  .string()
  .max(171)
  .refine((token) => {
    const bytes = Buffer.from(token, "base64url");
    return (
      bytes.toString("base64url") === token && namespaceName.safeParse(bytes.toString()).success
    );
  }, "Invalid pagination cursor");

const input = parameters.extend({
  cursor: cursor.optional(),
  prefix: z
    .string()
    .refine((s) => !s.includes("\0"), "Invalid prefix")
    .optional(),
  page_size: z
    .string()
    .regex(/^\d+$/)
    .refine((s) => Number(s) >= 1 && Number(s) <= 1000, "Expected 1 to 1000")
    .optional(),
});

export const list = operation(input, async (db, params) => {
  const size = Number(params.page_size ?? 100);
  const after = params.cursor ? Buffer.from(params.cursor, "base64url").toString() : "";
  const rows = await db
    .select({ id: namespaces.name })
    .from(namespaces)
    .where(
      and(gt(namespaces.name, after), sql`starts_with(${namespaces.name}, ${params.prefix ?? ""})`),
    )
    .orderBy(namespaces.name)
    .limit(size + 1);
  return {
    namespaces: rows.slice(0, size),
    next_cursor:
      rows.length > size ? Buffer.from(rows[size - 1].id).toString("base64url") : undefined,
  };
});
