import { z } from "zod";
import { search } from "../search";
import { multiQueryInput } from "./multi-query";
import { named, operation } from "./operation";
import { queryInput, snapshot } from "./search";

const input = named.extend({ body: z.union([queryInput, multiQueryInput]) });

export const explain = operation(input, (db, { name, body }) =>
  snapshot(db, name, (tx, ns) => search(tx, ns, body, true)),
);
