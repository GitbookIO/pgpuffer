import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate as applyMigrations } from "drizzle-orm/postgres-js/migrator";
import { connect, type Database } from "./index";
import journal from "./migrations/meta/_journal.json";

/** Run the same checked-in Drizzle migrations from source, npm or the compiled CLI. */
export async function migrate(databaseUrl: string) {
  // Drizzle reads its journal before starting its transaction. A session lock
  // on a dedicated single connection serializes that read across deploys.
  const { db, close } = connect(databaseUrl, 1);
  try {
    await db.execute(sql`SELECT pg_advisory_lock(190728, 0)`);
    await applyMigrations(db, {
      migrationsFolder: join(import.meta.dir, "migrations"),
      migrationsSchema: "pgpuffer",
    });
  } finally {
    await close();
  }
}

/** Service startup is read-only so the runtime role can have limited privileges. */
export async function checkDatabase(db: Database) {
  const [status] = await db.execute(sql`SELECT
    to_regclass('pgpuffer.__drizzle_migrations') IS NOT NULL AS initialized,
    EXISTS (SELECT FROM pg_extension WHERE extname = 'vector')
      AND to_regtype('vector') IS NOT NULL AS has_vector`);
  if (!status.initialized) throw new Error("Database is uninitialized. Run pgpuffer migrate.");
  if (!status.has_vector) throw new Error("pgvector is required in the database search path");
  const [row] = await db.execute(
    sql`SELECT max(created_at) AS version FROM pgpuffer.__drizzle_migrations`,
  );
  if (Number(row.version) < journal.entries.at(-1)!.when)
    throw new Error("Database migrations are pending. Run pgpuffer migrate.");
}
