import { expect, test } from "bun:test";
import Turbopuffer from "@turbopuffer/turbopuffer";
import { and, countDistinct, eq, inArray, sql } from "drizzle-orm";
import { start } from "../src";
import { connect } from "../src/db";
import { documents, slots, vectors } from "../src/db/schema";
import { integration } from "./integration";

integration("Namespace snapshots", ({ namespace, prefix }) => {
  test("shares buckets until either side changes and reclaims them on final deletion", async () => {
    const { db, close } = connect(process.env.PGPUFFER_TEST_DATABASE_URL!);
    const parent = namespace("parent");
    const child = namespace("child");
    const grandchild = namespace("grandchild");
    const rows = Array.from({ length: 300 }, (_, id) => ({
      id,
      field: "original",
      vector: [1, 0],
      cover: [0, 1, 0],
    }));
    try {
      await parent.write({
        upsert_rows: rows,
        distance_metric: "cosine_distance",
        schema: { cover: { type: "[3]f32", ann: true } },
      });
      await child.branchFrom({ source_namespace: prefix + "parent" });
      await grandchild.write({ branch_from_namespace: prefix + "child" });
      const counts = async () => {
        const [row] = await db
          .select({
            buckets: countDistinct(slots.bucket),
            documents: countDistinct(sql`(${documents.bucket}, ${documents.id})`),
            vectors: countDistinct(sql`(${vectors.bucket}, ${vectors.id}, ${vectors.attribute})`),
            native: sql<boolean>`bool_and(pg_typeof(${vectors.embedding}) = 'vector'::regtype)`,
            duplicated: sql<boolean>`bool_or(${documents.data} ?| array['vector','cover'])`,
          })
          .from(slots)
          .innerJoin(documents, eq(documents.bucket, slots.bucket))
          .innerJoin(
            vectors,
            and(eq(vectors.bucket, documents.bucket), eq(vectors.id, documents.id)),
          )
          .where(
            inArray(
              slots.namespace,
              ["parent", "child", "grandchild"].map((name) => prefix + name),
            ),
          );
        return row;
      };
      const before = await counts();
      expect(before).toMatchObject({
        documents: 300,
        vectors: 600,
        native: true,
        duplicated: false,
      });
      expect(before.buckets).toBeLessThanOrEqual(256);
      await child.write({ patch_rows: [{ id: 2, field: "child", child_only: true }] });
      expect((await counts()).buckets).toBe(before.buckets + 1);
      expect((await parent.schema()).child_only).toBeUndefined();
      await parent.write({ deletes: [2] });
      const lookup = {
        rank_by: ["id", "asc"] as ["id", "asc"],
        filters: ["id", "Eq", 2] as ["id", "Eq", number],
        include_attributes: true,
        top_k: 1,
      };
      expect((await parent.query(lookup)).rows).toEqual([]);
      expect((await child.query(lookup)).rows).toEqual([
        { ...rows[2], field: "child", child_only: true },
      ]);
      await parent.deleteAll();
      await child.deleteAll();
      expect((await grandchild.query(lookup)).rows).toEqual([rows[2]]);
      const old = await db
        .select({ bucket: slots.bucket })
        .from(slots)
        .where(eq(slots.namespace, prefix + "grandchild"));
      const buckets = old.map((row) => row.bucket);
      await grandchild.deleteAll();
      expect(await db.$count(documents, inArray(documents.bucket, buckets))).toBe(0);
      expect(await db.$count(vectors, inArray(vectors.bucket, buckets))).toBe(0);
    } finally {
      await close();
    }
  });

  test("read-only inherits independently and full copies survive source reuse", async () => {
    const source = namespace("seed");
    const branch = namespace("fork");
    const copy = namespace("copy");
    const original = { id: "x", updated: 0, cover: [0, 1, 0] };
    const replacement = { id: "x", updated: 1, cover: [0, -1, 0] };
    await source.write({
      upsert_rows: [original],
      schema: { cover: { type: "[3]f32", ann: true } },
      distance_metric: "cosine_distance",
    });
    await source.updateMetadata({ read_only: true });
    await branch.branchFrom({ source_namespace: prefix + "seed" });
    await copy.copyFrom({ source_namespace: prefix + "seed" });
    expect((await branch.metadata()).read_only).toBe(true);
    await branch.updateMetadata({ read_only: false });
    expect((await source.metadata()).read_only).toBe(true);
    await branch.write({ upsert_rows: [replacement] });
    await source.deleteAll();
    await source.write({ upsert_rows: [{ id: 42 }] });
    const nearest = (ns: typeof branch) =>
      ns.query({ rank_by: ["cover", "ANN", original.cover], limit: 1, include_attributes: true });
    expect((await nearest(copy)).rows).toEqual([{ ...original, $dist: 0 }]);
    await copy.updateMetadata({ read_only: false });
    await copy.write({ deletes: ["x"] });
    expect((await nearest(copy)).rows).toEqual([]);
    expect((await nearest(branch)).rows).toEqual([{ ...replacement, $dist: 2 }]);
  });

  test("invalid clones cannot destroy or partially replace a namespace", async () => {
    const dest = namespace("protected");
    const source = namespace("empty");
    await source.write({ create_namespace: true, schema: { id: "string" } });
    await expect(
      source.branchFrom({ source_namespace: prefix + "empty" }).asResponse(),
    ).rejects.toMatchObject({ status: 400 });
    await dest.write({ upsert_rows: [{ id: 100 }] });
    await expect(
      dest.branchFrom({ source_namespace: prefix + "empty" }).asResponse(),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      namespace()
        .branchFrom({ source_namespace: prefix + "absent" })
        .asResponse(),
    ).rejects.toMatchObject({ status: 404 });
    expect(await source.exists()).toBe(true);
    expect((await dest.metadata()).approx_row_count).toBe(1);
  });

  test("concurrent branches see one whole write and remain independent across instances", async () => {
    const shared = namespace("shared");
    const rows = Array.from({ length: 200 }, (_, id) => ({ id, generation: 0 }));
    await shared.write({ upsert_rows: rows });
    const databaseUrl = process.env.PGPUFFER_TEST_DATABASE_URL!;
    const second = await start({ databaseUrl, port: 0 });
    try {
      const client = new Turbopuffer({
        baseURL: second.url.origin,
        apiKey: "local",
        region: null,
        telemetry: false,
        maxRetries: 0,
      });
      const branches = Array.from({ length: 4 }, (_, i) => namespace("parallel-" + i));
      await Promise.all([
        ...branches.map((b) => b.branchFrom({ source_namespace: prefix + "shared" })),
        client
          .namespace(prefix + "shared")
          .write({ upsert_rows: rows.map((r) => ({ ...r, generation: 1 })) }),
      ]);
      await Promise.all(
        branches.map(async (b, i) => {
          const stats = await b.query({
            aggregate_by: { sum: ["Sum", "generation"], n: ["Count"] },
          });
          expect([0, 200]).toContain(stats.aggregations?.sum as number);
          expect(stats.aggregations?.n).toBe(200);
          await b.write({ patch_rows: [{ id: 0, generation: i + 2 }] });
        }),
      );
      await Promise.all([shared.deleteAll(), branches[0].deleteAll(), branches[1].deleteAll()]);
    } finally {
      await second.stop();
    }
    const restarted = await start({ databaseUrl, port: 0 });
    try {
      const client = new Turbopuffer({
        baseURL: restarted.url.origin,
        apiKey: "local",
        region: null,
        telemetry: false,
        maxRetries: 0,
      });
      const branch = client.namespace(prefix + "parallel-3");
      expect(
        (await branch.query({ rank_by: ["id", "asc"], include_attributes: true, top_k: 1 })).rows,
      ).toEqual([{ id: 0, generation: 5 }]);
    } finally {
      await restarted.stop();
    }
  });
});
