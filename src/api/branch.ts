import { clone, cloneBody, sourceSpec } from "./clone";
import { named, operation } from "./operation";

const body = cloneBody.extend({ branch_from_namespace: sourceSpec });

export const branch = operation(named.extend({ body }), (db, { name, body }) =>
  clone(db, name, body.branch_from_namespace, body.create_namespace, "branch"),
);
