import { BadRequestError, NotFoundError, PermissionDeniedError } from "@turbopuffer/turbopuffer";
import { expect, test } from "bun:test";
import { integration } from "./integration";

integration("Writes", ({ namespace }) => {
  test("creates an empty namespace, updates the schema, and enforces read-only mode", async () => {
    const ns = namespace();
    expect(await ns.exists()).toBe(false);
    await expect(
      ns.write({ create_namespace: false, upsert_rows: [{ id: "a" }] }).asResponse(),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(ns.write({ create_namespace: true }).asResponse()).rejects.toBeInstanceOf(
      BadRequestError,
    );
    expect(await ns.exists()).toBe(false);

    await ns.write({ create_namespace: true, schema: { id: "string", title: "string" } });
    expect(await ns.exists()).toBe(true);
    const schema = await ns.updateSchema({
      schema: { title: { type: "string", full_text_search: true } },
    });
    expect(schema.title.full_text_search).toBe(true);
    expect(await ns.schema()).toEqual(schema);
    expect(await ns.updateMetadata({ read_only: true })).toMatchObject({
      schema,
      approx_row_count: 0,
      approx_logical_bytes: 0,
      read_only: true,
      index: { status: "up-to-date" },
    });
    await expect(ns.write({ upsert_rows: [{ id: "a" }] }).asResponse()).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    await expect(ns.updateSchema({ schema: { size: "int" } }).asResponse()).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    expect(await ns.schema()).toEqual(schema);
    await ns.updateMetadata({ read_only: false });
    await ns.write({ upsert_rows: [{ id: "a", title: "hello" }] });
    expect((await ns.metadata()).approx_row_count).toBe(1);
    expect(await ns.deleteAll()).toEqual({ status: "OK" });
    expect(await ns.exists()).toBe(false);
    await expect(ns.metadata().asResponse()).rejects.toBeInstanceOf(NotFoundError);
  });

  test("upserts replace rows, patches retain other fields, and missing IDs are ignored", async () => {
    const ns = namespace();
    const id = "book/'é";
    const initial = await ns.write({
      upsert_columns: {
        id: [id, "page", "remove"],
        title: ["first", "second", null],
        tags: [["a"], ["b"], []],
      },
      return_affected_ids: true,
    });
    expect(initial).toMatchObject({
      status: "OK",
      rows_affected: 3,
      rows_upserted: 3,
      upserted_ids: [id, "page", "remove"],
    });
    const result = await ns.write({
      upsert_rows: [{ id, title: "new" }],
      patch_columns: { id: ["page", "missing"], title: [null, "ignored"] },
      deletes: ["remove", "absent"],
      return_affected_ids: true,
    });
    expect(result).toMatchObject({
      rows_affected: 3,
      patched_ids: ["page"],
      deleted_ids: ["remove"],
      upserted_ids: [id],
    });
    const { rows } = await ns.query({
      rank_by: ["id", "asc"],
      top_k: 10,
      include_attributes: true,
    });
    expect(rows).toEqual([
      { id, title: "new" },
      { id: "page", title: null, tags: ["b"] },
    ]);
    expect((await ns.metadata()).approx_row_count).toBe(2);
  });

  test("applies filter mutations before checking per-document write conditions", async () => {
    const ns = namespace();
    await ns.write({
      upsert_rows: [
        { id: 1, version: 5, stale: true },
        { id: 2, version: 2, stale: false },
        { id: 3, version: 3, stale: false },
        { id: 4, version: 4, stale: false },
      ],
    });
    const result = await ns.write({
      delete_by_filter: ["stale", "Eq", true],
      patch_by_filter: { filters: ["id", "Eq", 2], patch: { version: 3 } },
      upsert_rows: [
        { id: 1, version: 1 },
        { id: 3, version: 1 },
      ],
      upsert_condition: ["version", "Lt", { $ref_new: "version" }],
      patch_rows: [{ id: 2, version: 6 }],
      patch_condition: ["version", "Eq", 3],
      deletes: [4],
      delete_condition: ["stale", "Eq", true],
      return_affected_ids: true,
    });
    expect(result).toMatchObject({
      upserted_ids: [1],
      patched_ids: [2],
      deleted_ids: [1],
      rows_remaining: false,
    });
    expect(
      (await ns.query({ rank_by: ["id", "asc"], top_k: 10, include_attributes: ["version"] })).rows,
    ).toEqual([
      { id: 1, version: 1 },
      { id: 2, version: 6 },
      { id: 3, version: 3 },
      { id: 4, version: 4 },
    ]);
  });

  test("rejecting a mixed batch leaves data, schema, and metadata untouched", async () => {
    const ns = namespace();
    const original = [
      { id: 1, price: 20 },
      { id: 2, price: 10 },
    ];
    await ns.write({ upsert_rows: original });
    const before = await ns.metadata();
    await expect(
      ns
        .write({
          schema: { added: "bool" },
          delete_by_filter: ["id", "Eq", 1],
          upsert_rows: [
            { id: 3, price: 15, added: true },
            { id: 4, price: "wrong" },
          ],
        })
        .asResponse(),
    ).rejects.toBeInstanceOf(BadRequestError);
    await expect(
      ns.write({ upsert_columns: { id: [3, 4], price: [15] } }).asResponse(),
    ).rejects.toBeInstanceOf(BadRequestError);
    await expect(
      ns.write({ deletes: [2], patch_rows: [{ id: 2, price: 30 }] }).asResponse(),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(await ns.metadata()).toEqual(before);
    expect(
      (await ns.query({ rank_by: ["id", "asc"], top_k: 10, include_attributes: true })).rows,
    ).toEqual(original);
  });

  test("round-trips base64 vectors, preserves embeddings on patch and accounts for deletion", async () => {
    const ns = namespace();
    const bytes = Buffer.alloc(12);
    [0.1, 0.2, 0.3].forEach((value, i) => bytes.writeFloatLE(value, i * 4));
    const vector = bytes.toString("base64");
    await ns.write({ upsert_rows: [{ id: 0, vector }], distance_metric: "cosine_distance" });
    await ns.write({ patch_rows: [{ id: 0, name: "point" }] });
    await expect(
      ns.write({ patch_rows: [{ id: 0, vector: [1, 2, 3] }] }).asResponse(),
    ).rejects.toBeInstanceOf(BadRequestError);
    await expect(
      ns.write({ upsert_rows: [{ id: 1, vector: [1, 2] }] }).asResponse(),
    ).rejects.toBeInstanceOf(BadRequestError);
    const { rows } = await ns.query({
      rank_by: ["id", "asc"],
      top_k: 10,
      include_attributes: ["vector", "name"],
      vector_encoding: "base64",
    });
    expect(rows).toEqual([{ id: 0, vector, name: "point" }]);
    const metadata = await ns.metadata();
    expect(metadata.schema.vector.type).toBe("[3]f32");
    expect(metadata.approx_logical_bytes).toBeGreaterThan(0);
    await ns.write({ deletes: [0] });
    expect(await ns.metadata()).toMatchObject({ approx_row_count: 0, approx_logical_bytes: 0 });
  });

  test("concurrent conditional updates have a single winner", async () => {
    const ns = namespace();
    await ns.write({ upsert_rows: [{ id: 1, owner: "free" }] });
    const attempts = await Promise.all(
      ["a", "b", "c", "d"].map((owner) =>
        ns.write({
          patch_rows: [{ id: 1, owner }],
          patch_condition: ["owner", "Eq", "free"],
        }),
      ),
    );
    expect(attempts.map((result) => result.rows_patched).sort()).toEqual([0, 0, 0, 1]);
  });
});
