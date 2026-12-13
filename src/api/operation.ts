import { z } from "zod";
import { bad } from "../common";
import type { Database } from "../db";

export const namespaceName = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,128}$/)
  .refine((name) => name !== "." && name !== "..", "Invalid namespace name");

// Generated SDKs use this parameter to distinguish operations sharing a URL.
// The request body determines which operation runs, including for raw HTTP clients.
export const parameters = z.strictObject({ stainless_overload: z.string().optional() });
export const named = z.strictObject({ name: namespaceName, params: parameters });
export const distanceMetric = z.enum(["cosine_distance", "euclidean_squared"]);
export const expression = z.tuple([z.string(), z.unknown().nonoptional()], z.unknown());

/** Validate the wire shape before starting a transaction. Keep the original
 * dynamic keys for the schema and expression validators, including reserved
 * attribute names that Zod omits from parsed records. Do not transform inputs. */
export function operation<T, R>(
  schema: z.ZodType<T, T>,
  run: (db: Database, input: T) => Promise<R>,
) {
  return async (db: Database, input: unknown) => {
    const result = schema.safeParse(input);
    if (!result.success) {
      const issue = result.error.issues[0];
      bad(`Invalid ${issue.path.join(".") || "request"}: ${issue.message}`);
    }
    return run(db, input as T);
  };
}
