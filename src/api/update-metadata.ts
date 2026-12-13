import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { ApiError } from "../common";
import { namespaces } from "../db/schema";
import { lockNames } from "../db/storage";
import { metadataResponse } from "./metadata";
import { named, operation } from "./operation";

const input = named.extend({ body: z.strictObject({ read_only: z.boolean() }) });

export const updateMetadata = operation(input, (db, { name, body }) =>
  db.transaction(
    async (tx) => {
      await lockNames(tx, [name]);
      const [updated] = await tx
        .update(namespaces)
        .set({ read_only: body.read_only, updated_at: sql`clock_timestamp()` })
        .where(eq(namespaces.name, name))
        .returning();
      if (!updated) throw new ApiError(404, "Namespace does not exist");
      return metadataResponse(updated);
    },
    { isolationLevel: "read committed" },
  ),
);
