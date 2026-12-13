import { named, operation } from "./operation";
import { queryInput, runQuery } from "./search";

export const query = operation(named.extend({ body: queryInput }), (db, { name, body }) =>
  runQuery(db, name, body),
);
