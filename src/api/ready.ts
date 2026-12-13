import { sql } from "drizzle-orm";
import { z } from "zod";
import { operation } from "./operation";

export const ready = operation(z.strictObject({}), async (db) => {
  try {
    await db.execute(sql`SELECT 1`);
    return Response.json({ status: "ok" });
  } catch {
    return Response.json({ status: "unavailable" }, { status: 503 });
  }
});
