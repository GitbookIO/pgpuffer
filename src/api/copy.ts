import { clone, cloneBody, sourceSpec } from "./clone";
import { named, operation } from "./operation";

const body = cloneBody.extend({ copy_from_namespace: sourceSpec });

export const copy = operation(named.extend({ body }), (db, { name, body }) =>
  clone(db, name, body.copy_from_namespace, body.create_namespace, "copy"),
);
