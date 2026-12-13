import { describe, expect, test } from "bun:test";
import { ApiError, type Obj, type Row, type Schema } from "../src/common";
import { prepareWrite } from "../src/documents/write";

function write(body: Obj, rows: Row[] = [], schema: Schema = {}) {
  return prepareWrite(body).apply(rows, schema);
}

describe("write planning", () => {
  const rows = [
    { id: 1, version: 1, title: "before" },
    { id: 2, version: 2, title: "original" },
    { id: 3, version: 1, title: "gone" },
  ];
  const { schema } = write({ upsert_rows: rows });
  test("combines columns, patches and deletes, touching only specified IDs", () => {
    const plan = prepareWrite({
      upsert_columns: { id: [1, 4], version: [2, 1] },
      patch_rows: [
        { id: 2, version: 3 },
        { id: 5, version: 4 },
      ],
      deletes: [3, 6],
      return_affected_ids: true,
    });
    expect(plan.ids).toEqual([1, 4, 2, 5, 3, 6]);
    const result = plan.apply(rows, schema);
    expect(result.response).toMatchObject({
      status: "OK",
      rows_affected: 4,
      rows_upserted: 2,
      rows_patched: 1,
      rows_deleted: 1,
      deleted_ids: [3],
      upserted_ids: [1, 4],
      patched_ids: [2],
    });
    expect(result.deletes).toEqual([3]);
    expect(result.upserts).toEqual([
      { id: 1, version: 2 },
      { id: 4, version: 1 },
      { id: 2, version: 3, title: "original" },
    ]);
    expect(rows[1].version).toBe(2);
  });

  test("conditions evaluate against old values and allow previously absent upserts", () => {
    const newer = ["version", "Lt", { $ref_new: "version" }];
    const result = write(
      {
        upsert_rows: [
          { id: 1, version: 1 },
          { id: 7, version: 0 },
        ],
        upsert_condition: newer,
        patch_columns: { id: [2], version: [4], title: [null] },
        patch_condition: newer,
        deletes: [3],
        delete_condition: ["version", "Gt", 2],
        return_affected_ids: true,
      },
      rows,
      schema,
    );
    expect(result.upserts).toEqual([
      { id: 7, version: 0 },
      { id: 2, version: 4, title: null },
    ]);
    expect(result.response).toMatchObject({
      rows_affected: 2,
      rows_deleted: 0,
      upserted_ids: [7],
      patched_ids: [2],
    });
    expect(result.response).not.toHaveProperty("deleted_ids");
  });

  test("applies filter deletes and patches in order before individual writes", () => {
    const plan = prepareWrite({
      delete_by_filter: ["version", "Eq", 1],
      patch_by_filter: { filters: ["id", "Gte", 1], patch: { title: "patched" } },
      patch_rows: [
        { id: 2, version: 10 },
        { id: 3, version: 10 },
      ],
      patch_condition: ["title", "Eq", "patched"],
      upsert_rows: [{ id: 1, title: "re-created" }],
      return_affected_ids: true,
    });
    expect(plan.ids).toBeNull();
    const result = plan.apply(rows, schema);
    expect(result.response).toMatchObject({
      rows_remaining: false,
      deleted_ids: [1, 3],
      patched_ids: [2],
      upserted_ids: [1],
    });
    expect(result.deletes).toEqual([3]);
    expect(result.upserts).toEqual([
      { id: 2, title: "patched", version: 10 },
      { id: 1, title: "re-created" },
    ]);
  });

  test("filter patch limits are atomic unless partial updates are enabled", () => {
    const many = Array.from({ length: 50_001 }, (_, id) => ({ id, version: 1 }));
    const request = { patch_by_filter: { filters: ["version", "Eq", 1], patch: { version: 2 } } };
    expect(() => write(request, many, schema)).toThrow(/exceeds/);
    expect(many[0].version).toBe(1);
    const result = write({ ...request, patch_by_filter_allow_partial: true }, many, schema);
    expect(result.response).toMatchObject({ rows_remaining: true, rows_affected: 50_000 });
  });

  test("rejects malformed or ambiguous writes", () => {
    for (const body of [
      {},
      { upsert_rows: [{}] },
      { patch_columns: { id: [1], title: [] } },
      { upsert_rows: [{ id: 1 }], deletes: [1] },
      { deletes: [2, 2] },
      { delete_by_filter: null },
      { patch_by_filter: { patch: { version: 1 } } },
      { patch_by_filter: { filters: ["id", "Eq", 1], patch: { id: 3 } } },
      { upsert_rows: [], upsert_columns: { id: [] } },
      { upsert_rows: [{ id: 1, $dist: 4 }] },
      { upsert_columns: { id: [1], ["__proto__"]: ["bad"] } },
      { deletes: ["1"] },
      { upsert_rows: [{ id: -1 }] },
      { upsert_rows: [{ id: 2 ** 53 }] },
      { upsert_rows: [{ id: "é".repeat(33) }] },
      { upsert_rows: [{ id: 1, title: "\ud800" }] },
      { upsert_rows: [{ id: 4, title: false }] },
    ])
      expect(() => write(body, rows, schema)).toThrow(ApiError);
  });
});

describe("schema and vectors", () => {
  test("infers nullable and array fields across a batch, and normalizes typed attributes", () => {
    const result = write({
      schema: {
        published: "datetime",
        aliases: "[]uuid",
        description: { type: "string", full_text_search: true },
      },
      upsert_rows: [
        {
          id: "a",
          tags: [],
          role: null,
          published: "2025-01-03T11:00:00+02:00",
          aliases: ["AA013F55-636C-4CAD-8495-3F11BDA5B855"],
        },
        { id: "b", tags: [1, 3], role: "editor", published: "2025-01-02T09:00:00" },
      ],
    });
    expect(result.schema).toMatchObject({
      id: { type: "string" },
      tags: { type: "[]int" },
      role: { type: "string" },
      description: { filterable: false, full_text_search: true },
    });
    expect(result.upserts[0].published).toBe("2025-01-03T09:00:00.000Z");
    expect(result.upserts[1].published).toBe("2025-01-02T09:00:00.000Z");
    expect(result.upserts[0].aliases).toEqual(["aa013f55-636c-4cad-8495-3f11bda5b855"]);
  });

  test("updates existing index settings without mutating earlier schema", () => {
    const { schema } = write({ schema: { id: "string", title: "string" } });
    const update = write(
      { schema: { title: { full_text_search: true }, price: "float" } },
      [],
      schema,
    );
    expect(schema.title.full_text_search).toBeUndefined();
    expect(update.schema.title).toEqual({
      type: "string",
      filterable: true,
      full_text_search: true,
    });
    expect(update.response.rows_affected).toBe(0);
    expect(() => write({ schema: { title: "int" } }, [], schema)).toThrow(/Cannot change/);
    expect(() =>
      write(
        { upsert_rows: [{ id: "a", vector: [1] }], distance_metric: "cosine_distance" },
        [],
        schema,
      ),
    ).toThrow(/Cannot add vector/);
  });

  test("handles multiple vector fields, base64, required dimensions, and unpatchable vectors", () => {
    const result = write({
      schema: { cover: { type: "[3]f16", ann: true } },
      upsert_rows: [{ id: 1, vector: "AACAPwAAAAA=", cover: [0.1, 1, 0] }],
      distance_metric: "cosine_distance",
    });
    expect(result.schema.vector).toMatchObject({
      type: "[2]f32",
      ann: { distance_metric: "cosine_distance" },
    });
    expect(result.upserts[0].vector).toEqual([1, 0]);
    expect(result.upserts[0].cover).toEqual([Math.f16round(0.1), 1, 0]);
    for (const body of [
      { upsert_rows: [{ id: 1, vector: [1, 2] }] },
      { upsert_rows: [{ id: 2, vector: [1, 2, 3], cover: [1, 2, 3] }] },
      { patch_rows: [{ id: 1, vector: null }] },
      { patch_by_filter: { filters: ["id", "Eq", 1], patch: { cover: [0, 1, 2] } } },
      { distance_metric: "euclidean_squared", upsert_rows: result.upserts },
    ])
      expect(() => write(body, result.upserts, result.schema)).toThrow(ApiError);
  });

  test("rejects unsupported schema settings and invalid typed attributes", () => {
    for (const body of [
      { schema: { tag: "object" } },
      { schema: { id: "int" } },
      { schema: { id: "uuid" }, upsert_rows: [{ id: "not-a-uuid" }] },
      { schema: { blob: "bytes" }, upsert_rows: [{ id: 1, blob: "not_base64" }] },
      {
        schema: { vector: "[2]i8" },
        upsert_rows: [{ id: 1, vector: [0, 128] }],
        distance_metric: "euclidean_squared",
      },
      { schema: { size: { type: "int", full_text_search: true } } },
      { schema: { value: { type: "string", embed: "model" } } },
      { schema: { date: "datetime" }, upsert_rows: [{ id: 1, date: "2023-02-29" }] },
      { schema: { nums: "[]uint" }, upsert_rows: [{ id: 1, nums: [1, -2] }] },
      { upsert_rows: [{ id: 1, vector: [1, 2] }] },
      { upsert_rows: [{ id: 1, bad: [1, "two"] }] },
      { upsert_rows: [{ id: 1, bad: { prop: "nested" } }] },
      { upsert_rows: [{ id: 1 }, { id: "2" }] },
    ])
      expect(() => write(body)).toThrow(ApiError);
  });
});
