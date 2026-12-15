import { describe, expect, test } from "bun:test";
import { ApiError, type Obj, type Row, type Schema } from "../src/common";
import { fuse, projection, query } from "../src/search/evaluate";

const schema: Schema = {
  id: { type: "uint" },
  title: { type: "string", full_text_search: true, fuzzy: true },
  text: { type: "string", full_text_search: true },
  category: { type: "string" },
  price: { type: "float" },
  tags: { type: "[]string", full_text_search: { tokenizer: "pre_tokenized_array" } },
  vector: { type: "[2]f32", ann: { distance_metric: "cosine_distance" } },
};
const rows: Row[] = [
  {
    id: 10,
    title: "Atlantic salmon",
    text: "🐟 Fresh catch. Salmon from the sea.",
    category: "fish",
    price: 6,
    tags: ["cold", "salt", "salt"],
    vector: [2, 0],
  },
  {
    id: 2,
    title: "Trout",
    text: "From a mountain stream",
    category: "fish",
    price: 4,
    tags: ["cold", "fresh"],
    vector: [0, 1],
  },
  { id: 6, title: "Rocks", text: "Salmon salmon", category: "other", price: null, vector: [-2, 0] },
  { id: 8, title: "Water", category: "other", vector: [0, 0] },
];

function search(body: Obj) {
  return query(rows, schema, body).rows as Row[];
}

describe("ordering and projections", () => {
  test("default projection includes only ids, numeric id order and deterministic ties", () => {
    expect(search({ rank_by: ["id", "asc"] })).toEqual([
      { id: 2 },
      { id: 6 },
      { id: 8 },
      { id: 10 },
    ]);
    expect(
      search({
        rank_by: [
          ["price", "asc"],
          ["id", "desc"],
        ],
      }),
    ).toEqual([{ id: 8 }, { id: 6 }, { id: 2 }, { id: 10 }]);
    expect(
      search({ rank_by: ["price", "desc"], offset: 1, top_k: 2, include_attributes: ["category"] }),
    ).toEqual([
      { id: 2, category: "fish" },
      { id: 6, category: "other" },
    ]);
    expect(rows[0].id).toBe(10);
  });

  test("exclude returns all other fields and ignores unknown attributes", () => {
    expect(
      projection(schema, { exclude_attributes: ["id", "vector", "missing"] })(rows[3]),
    ).toEqual({
      id: 8,
      title: "Water",
      category: "other",
    });
    expect(projection(schema, { include_attributes: true })(rows[0])).toEqual(rows[0]);
  });

  test("encodes projected vectors as little-endian float32", () => {
    const render = projection(schema, {
      include_attributes: ["vector"],
      vector_encoding: "base64",
    });
    expect(render(rows[0])).toEqual({ id: 10, vector: "AAAAQAAAAAA=" });
  });

  test("orders supplementary characters by UTF-8 bytes consistently with SQL", () => {
    const docs = [{ id: "🐟" }, { id: "\ue000" }, { id: "café" }];
    expect(query(docs, { id: { type: "string" } }, { rank_by: ["id", "asc"] })).toEqual({
      rows: [{ id: "café" }, { id: "\ue000" }, { id: "🐟" }],
    });
  });

  test("limit.per diversifies before applying the page offset", () => {
    expect(
      search({
        rank_by: ["id", "desc"],
        limit: { total: 2, per: { attributes: ["category"], limit: 1 } },
        offset: 1,
      }),
    ).toEqual([{ id: 8 }]);
  });
});

describe("text search and computed attributes", () => {
  test("BM25 rewards higher term frequency and shorter documents", () => {
    const ranked = search({ rank_by: ["text", "BM25", "salmon"] });
    expect(ranked.map((row) => row.id)).toEqual([6, 10]);
    expect(Number(ranked[0].$dist)).toBeGreaterThan(Number(ranked[1].$dist));
  });

  test("filtered and computed BM25 scores use namespace statistics", () => {
    const rank_by = ["text", "BM25", "salmon"];
    const unfiltered = search({ rank_by }).find((row) => row.id === 10);
    const [filtered] = search({
      rank_by,
      filters: ["id", "Eq", 10],
      compute_attributes: { score: rank_by },
    });
    expect(filtered.$dist).toEqual(unfiltered?.$dist);
    expect(filtered.score).toEqual(unfiltered?.$dist);
    expect(search({ rank_by, filters: ["id", "In", [2, 8]] })).toEqual([]);
    expect(query([], schema, { rank_by })).toEqual({ rows: [] });
  });

  test("weighted terms, max, filters and computed flags share matching rules", () => {
    const title = ["title", "BM25", "sal", { last_as_prefix: true }];
    const result = search({
      rank_by: [
        "Sum",
        [
          [
            "Max",
            [
              ["Product", 3, title],
              ["text", "BM25", "salmon"],
            ],
          ],
          ["Product", 2, ["category", "Eq", "fish"]],
        ],
      ],
      compute_attributes: {
        prefix: title,
        phrase: ["text", "ContainsTokenSequence", "salmon from"],
      },
    });
    expect(result[0]).toEqual({ id: 10, $dist: 5, prefix: 1, phrase: 1 });
    expect(result[1]).toEqual({ id: 2, $dist: 2, prefix: 0, phrase: 0 });
    expect(result.map((r) => r.id)).toEqual([10, 2, 6]);
  });

  test("pre-tokenized query and repeated query terms", () => {
    const [one] = search({ rank_by: ["tags", "BM25", ["salt"]] });
    const [two] = search({ rank_by: ["tags", "BM25", ["salt", "salt"]] });
    expect(one.id).toBe(10);
    expect(Number(two.$dist) / Number(one.$dist)).toBeCloseTo(1.8);
  });

  test("numeric attributes with saturation and decay", () => {
    expect(
      search({
        rank_by: ["Saturate", ["Attribute", "price"], { midpoint: 6 }],
        limit: 1,
        compute_attributes: {
          promotion: ["Decay", ["Dist", ["Attribute", "price"], 4], { midpoint: 2 }],
        },
      }),
    ).toEqual([{ id: 10, $dist: 0.5, promotion: 0.5 }]);
  });

  test("datetime decay interprets an unzoned origin in UTC", () => {
    const fields = { ...schema, created: { type: "datetime" } };
    const docs = [{ id: 1, created: "2024-01-01T12:00:00.000Z" }, { id: 2 }];
    expect(
      query(docs, fields, {
        rank_by: [
          "Decay",
          ["Dist", ["Attribute", "created"], "2024-01-01T18:00:00"],
          { midpoint: "6h" },
        ],
      }),
    ).toEqual({ rows: [{ id: 1, $dist: 0.5 }] });
  });

  test("highlights score fragments independently and report absolute offsets", () => {
    for (const [encoding, start] of [
      ["utf-8", 18],
      ["utf-16", 16],
      ["codepoints", 15],
    ] as const) {
      const result = search({
        rank_by: ["id", "desc"],
        limit: 1,
        compute_attributes: {
          excerpt: [
            "Highlight",
            "text",
            {
              rank_fragments_by: ["$fragment", "BM25", "salmon"],
              fragment_by: "sentence",
              fragment_limit: 1,
              include_offsets: encoding,
            },
          ],
        },
      });
      expect(result).toEqual([
        {
          id: 10,
          excerpt: [
            {
              text: "Salmon from the sea.",
              fragment_range: [start, start + 20],
              match_ranges: [[start, start + 6]],
            },
          ],
        },
      ]);
    }
  });

  test("Fuzzy contributes 1 to ranking and supports highlighting", () => {
    const fuzzy = [
      "title",
      "Fuzzy",
      "salmom",
      { max_edit_distance: [{ min_query_chars: 6, distance: 1 }], case_sensitive: false },
    ];
    expect(
      search({
        rank_by: ["Product", fuzzy, 3],
        compute_attributes: {
          words: ["Highlight", "title", { fragment_by: "word" }],
        },
      }),
    ).toEqual([{ id: 10, $dist: 3, words: [{ text: "salmon" }] }]);
  });

  test("whole-text highlights include fuzzy matches before and after an exact match", () => {
    const title = "🐟 salmom salmon salmom";
    const options = { max_edit_distance: [{ min_query_chars: 6, distance: 1 }] };
    const result = query([{ id: 1, title }], schema, {
      rank_by: ["title", "Fuzzy", "salmon", options],
      compute_attributes: {
        hits: ["Highlight", "title", { fragment_by: "none", include_offsets: "utf-16" }],
      },
    });
    const match_ranges = [
      [3, 9],
      [10, 16],
      [17, 23],
    ];
    expect(result.rows).toEqual([
      { id: 1, $dist: 1, hits: [{ text: title, fragment_range: [0, 23], match_ranges }] },
    ]);
  });
});

describe("aggregations", () => {
  const aggregate_by = {
    total: ["Count"],
    priced: ["Count", "price"],
    sum: ["Sum", "price"],
    mean: ["Avg", "price"],
    low: ["Min", "price"],
    high: ["Max", "price"],
    mid: ["ApproxPercentile", "price", 0.5],
  };
  test("numeric aggregates ignore null values", () => {
    expect(query(rows, schema, { aggregate_by })).toEqual({
      aggregations: { total: 4, priced: 2, sum: 10, mean: 5, low: 4, high: 6, mid: 5 },
    });
    expect(query([], schema, { aggregate_by })).toEqual({
      aggregations: { total: 0, priced: 0, sum: 0 },
    });
  });

  test("group keys order pages and omit all-null averages", () => {
    expect(
      query(rows, schema, { aggregate_by, group_by: ["category"], offset: 1, top_k: 1 }),
    ).toEqual({
      aggregation_groups: [{ category: "other", total: 2, priced: 0, sum: 0 }],
    });
  });

  test("ForEachUnique uses each distinct tag once per document", () => {
    expect(
      query(rows, schema, {
        aggregate_by: { n: ["Count"] },
        group_by: [{ tag: ["ForEachUnique", "tags"] }, "category"],
      }),
    ).toEqual({
      aggregation_groups: [
        { category: "fish", tag: "cold", n: 2 },
        { category: "fish", tag: "fresh", n: 1 },
        { category: "fish", tag: "salt", n: 1 },
      ],
    });
  });
});

test("weighted reciprocal rank fusion deduplicates ids and replaces raw scores", () => {
  const results = [
    {
      rows: [
        { id: 1, $dist: 0 },
        { id: 2, $dist: 0.4 },
      ],
    },
    {
      rows: [
        { id: 2, $dist: 15 },
        { id: 3, $dist: 14 },
      ],
    },
  ];
  expect(
    fuse(results, { rerank_by: ["RRF", { weights: [2, 1], rank_constant: 1 }], limit: 2 }),
  ).toEqual({
    results: [
      {
        rows: [
          { id: 2, $dist: 2 / 3 + 1 / 2 },
          { id: 1, $dist: 1 },
        ],
      },
    ],
  });
  expect(fuse(results, { rerank_by: ["RRF"], limit: { total: 1 }, offset: 1 })).toEqual({
    results: [{ rows: [{ id: 1, $dist: 1 / 61 }] }],
  });
  expect(() => fuse(results, { rerank_by: ["RRF"], offset: 1 })).toThrow(ApiError);
  expect(() => fuse(results, { rerank_by: ["RRF"], limit: 0 })).toThrow(ApiError);
  expect(() => fuse(results, { rerank_by: ["RRF", { weights: [1] }] })).toThrow(ApiError);
});

test("invalid queries fail before execution, even on empty namespaces", () => {
  const invalid = [
    {},
    { rank_by: ["tags", "asc"] },
    { rank_by: ["unknown", "desc"] },
    { rank_by: ["title", "BM25", ""] },
    { rank_by: ["category", "BM25", "words"] },
    { rank_by: ["id", "asc"], offset: 9900, limit: 101 },
    { rank_by: ["id", "desc"], top_k: 2, limit: 1 },
    { rank_by: ["id", "desc"], include_attributes: true, exclude_attributes: ["title"] },
    { rank_by: ["id", "desc"], include_attributes: ["missing"] },
    { aggregate_by: { invalid: ["Sum", "title"] } },
    { rank_by: ["id", "desc"], aggregate_by: { n: ["Count"] } },
    { rank_by: ["id", "asc"], group_by: ["category"] },
    { rank_by: ["price", "asc"], compute_attributes: { id: ["category", "Eq", "fish"] } },
  ];
  for (const body of invalid) expect(() => query([], schema, body)).toThrow(ApiError);
});
