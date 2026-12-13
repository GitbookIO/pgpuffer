import { z } from "zod";
import { recall as measureRecall } from "../search";
import { expression, named, operation } from "./operation";
import { count, snapshot } from "./search";

const body = z.strictObject({
  rank_by: z
    .tuple([z.string(), z.literal("ANN"), z.union([z.array(z.number()).min(1), z.string()])])
    .optional(),
  filters: expression.optional(),
  num: z.int().min(1).max(100).optional(),
  top_k: count.optional(),
  include_ground_truth: z.boolean().optional(),
});

export const recall = operation(named.extend({ body }), (db, { name, body }) =>
  snapshot(db, name, (tx, ns) => measureRecall(tx, ns, body)),
);
