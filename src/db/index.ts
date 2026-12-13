import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export type Database = PostgresJsDatabase<typeof schema>;

export function connect(url: string, max = 10) {
  if (!/^postgres(ql)?:\/\//i.test(url)) throw new Error("Expected a PostgreSQL connection URL");
  const client = postgres(url, { max, idle_timeout: 30, connect_timeout: 10, onnotice: () => {} });
  return {
    db: drizzle(client, { schema }),
    close: () => client.end(),
  };
}
