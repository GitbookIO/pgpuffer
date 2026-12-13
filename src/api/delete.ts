import { dropNamespace, getNamespace, lockNames } from "../db/storage";
import { named, operation } from "./operation";

export const deleteNamespace = operation(named, (db, { name }) =>
  db.transaction(
    async (tx) => {
      await lockNames(tx, [name]);
      await dropNamespace(tx, await getNamespace(tx, name));
      return { status: "OK" };
    },
    { isolationLevel: "read committed" },
  ),
);
