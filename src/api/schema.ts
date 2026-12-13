import { getNamespace } from "../db/storage";
import { named, operation } from "./operation";

export const schema = operation(
  named,
  async (db, { name }) => (await getNamespace(db, name)).schema,
);
