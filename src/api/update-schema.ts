import { applyWrite, namespaceSchema } from "./mutation";
import { named, operation } from "./operation";

export const updateSchema = operation(
  named.extend({ body: namespaceSchema }),
  async (db, { name, body }) => {
    const change = await applyWrite(db, name, { schema: body }, false);
    return change.schema;
  },
);
