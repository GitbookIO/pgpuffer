import { getNamespace } from "../db/storage";
import { named, operation } from "./operation";

export const warm = operation(named, async (db, { name }) => {
  await getNamespace(db, name);
  return { status: "ACCEPTED", message: "PostgreSQL manages the cache" };
});
