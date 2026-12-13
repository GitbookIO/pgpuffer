import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { connect } from "../src/db";
import { checkDatabase, migrate } from "../src/db/migrate";
import journal from "../src/db/migrations/meta/_journal.json";

const url = process.env.PGPUFFER_TEST_DATABASE_URL;

test.skipIf(!url)("concurrent migrations apply each journal entry once", async () => {
  const { db, close } = connect(url!);
  try {
    await Promise.all([migrate(url!), migrate(url!)]);
    await checkDatabase(db);
    const versions = async () => {
      const rows = await db.execute(
        sql`SELECT created_at FROM pgpuffer.__drizzle_migrations ORDER BY id`,
      );
      return rows.map((row) => Number(row.created_at));
    };
    const applied = await versions();
    expect(applied).toEqual(journal.entries.map((entry) => entry.when));
    await migrate(url!);
    expect(await versions()).toEqual(applied);

    // Hide the extension only within this transaction, leaving the database intact.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL search_path TO pg_catalog`);
      await expect(checkDatabase(tx)).rejects.toThrow("pgvector is required");
    });
  } finally {
    await close();
  }
});
