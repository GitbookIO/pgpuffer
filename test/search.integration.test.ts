import { expect, test } from "bun:test";
import { integration } from "./integration";

integration("Search", ({ namespace }) => {
  async function catalog() {
    const ns = namespace();
    await ns.write({
      distance_metric: "cosine_distance",
      schema: {
        title: { type: "string", full_text_search: true },
        tags: "[]string",
        cover: { type: "[3]f32", ann: true },
      },
      upsert_rows: [
        {
          id: 10,
          title: "Coral reef",
          region: "south",
          tags: ["blue", "warm"],
          depth: 8,
          vector: [1, 0],
          cover: [0, 0, -1],
        },
        {
          id: 2,
          title: "Coral island",
          region: "south",
          tags: ["warm"],
          depth: 3,
          vector: [0, 2],
          cover: [0, 0, 1],
        },
        {
          id: 4,
          title: "Fjord",
          region: "north",
          tags: ["cold"],
          depth: 12,
          vector: [-1, 0],
          cover: [0, 1, 0],
        },
        {
          id: 6,
          title: "Glacier",
          region: "north",
          tags: [],
          depth: null,
          vector: [0, 0],
          cover: [0, -1, 0],
        },
      ],
    });
    return ns;
  }

  test("SQL filtering, ordering and count agree with the in-process evaluator", async () => {
    const ns = await catalog();
    const sorted = await ns.query({
      rank_by: ["depth", "asc"],
      filters: [
        "And",
        [
          ["region", "In", ["south", "north"]],
          ["Not", ["depth", "Gte", 10]],
        ],
      ],
      include_attributes: ["title"],
      limit: 10,
    });
    expect(sorted.rows).toEqual([
      { id: 6, title: "Glacier" },
      { id: 2, title: "Coral island" },
      { id: 10, title: "Coral reef" },
    ]);

    const { results } = await ns.multiQuery({
      consistency: { level: "eventual" },
      queries: [
        {
          rank_by: [
            ["depth", "asc"],
            ["id", "asc"],
          ],
          filters: ["depth", "Lt", 10],
          include_attributes: ["title"],
          top_k: 10,
        },
        { aggregate_by: { matches: ["Count"] }, filters: ["region", "Eq", "south"] },
        {
          aggregate_by: { matches: ["Count"], sum: ["Sum", "depth"], covers: ["Count", "cover"] },
          filters: ["tags", "Contains", "warm"],
        },
        { aggregate_by: { n: ["Count"], sum: ["Sum", "depth"] }, group_by: ["region"] },
      ],
    });
    expect(results).toEqual([
      { rows: sorted.rows },
      { aggregations: { matches: 2 } },
      { aggregations: { matches: 2, sum: 11, covers: 2 } },
      {
        aggregation_groups: [
          { region: "north", n: 2, sum: 12 },
          { region: "south", n: 2, sum: 11 },
        ],
      },
    ]);
  });

  test("array membership restricts vector candidates before top-k", async () => {
    const ns = await catalog();
    const result = await ns.query({
      rank_by: ["vector", "ANN", [1, 0]],
      filters: [
        "And",
        [
          ["tags", "ContainsAny", ["warm", "cold"]],
          ["tags", "NotContains", "blue"],
        ],
      ],
      top_k: 1,
    });
    expect(result.rows).toEqual([{ id: 2, $dist: 1 }]);
    const excluded = await ns.query({
      rank_by: ["id", "asc"],
      filters: ["tags", "NotContainsAny", ["warm", "cold"]],
    });
    expect(excluded.rows).toEqual([{ id: 6 }]);
  });

  test("weighted full-text ranking with prefix, filter boosts, flags and highlights", async () => {
    const ns = await catalog();
    const { rows } = await ns.query({
      rank_by: [
        "Sum",
        [
          ["Product", 2, ["title", "BM25", "cor", { last_as_prefix: true }]],
          ["tags", "Contains", "blue"],
        ],
      ],
      filters: ["title", "ContainsAnyToken", "cor", { last_as_prefix: true }],
      compute_attributes: {
        reef: ["title", "ContainsTokenSequence", "coral reef"],
        snippet: ["Highlight", "title", { fragment_by: "word", include_offsets: "utf-16" }],
      },
      include_attributes: ["title"],
      limit: 3,
    });
    const snippet = [{ text: "Coral", fragment_range: [0, 5], match_ranges: [[0, 5]] }];
    expect(rows).toEqual([
      { id: 10, title: "Coral reef", $dist: 3, reef: 1, snippet },
      { id: 2, title: "Coral island", $dist: 2, reef: 0, snippet },
    ]);
  });

  test("custom highlights combine BM25 and repeated fuzzy matches", async () => {
    const ns = namespace();
    const content = "Pufferfish swim near a dolphin and a dolphin.";
    await ns.write({
      schema: { content: { type: "string", full_text_search: true, fuzzy: true } },
      upsert_rows: [
        { id: 1, content },
        { id: 2, content: null },
      ],
    });
    const rank_fragments_by = [
      "Sum",
      [
        ["$fragment", "BM25", "pufferfish"],
        [
          "$fragment",
          "Fuzzy",
          "dolpin",
          { max_edit_distance: [{ min_query_chars: 6, distance: 1 }] },
        ],
      ],
    ];
    const { rows } = await ns.query({
      rank_by: ["id", "asc"],
      compute_attributes: {
        passages: ["Highlight", "content", { rank_fragments_by, include_offsets: "utf-8" }],
      },
    });
    const match_ranges = [
      [0, 10],
      [23, 30],
      [37, 44],
    ];
    expect(rows).toEqual([
      { id: 1, passages: [{ text: content, fragment_range: [0, 45], match_ranges }] },
      { id: 2, passages: [] },
    ]);
  });

  test("exact cosine distances, zero vectors and little-endian float32 responses", async () => {
    const ns = await catalog();
    const { results } = await ns.multiQuery({
      vector_encoding: "base64",
      queries: [
        { rank_by: ["vector", "ANN", [1, 0]], limit: 4, include_attributes: ["vector"] },
        {
          rank_by: ["vector", "kNN", [1, 0]],
          limit: 4,
          compute_attributes: { distance: ["vector", "VectorDist", [1, 0]] },
        },
        { rank_by: ["vector", "ANN", [1, 0]], filters: ["region", "Eq", "north"], limit: 1 },
      ],
    });
    const expected = [
      { id: 10, $dist: 0 },
      { id: 2, $dist: 1 },
      { id: 6, $dist: 1 },
      { id: 4, $dist: 2 },
    ];
    const vectors = ["AACAPwAAAAA=", "AAAAAAAAAEA=", "AAAAAAAAAAA=", "AACAvwAAAAA="];
    expect(results[0].rows).toEqual(expected.map((row, i) => ({ ...row, vector: vectors[i] })));
    expect(results[1].rows).toEqual(expected.map((row) => ({ ...row, distance: row.$dist })));
    expect(results[2].rows).toEqual([{ id: 6, $dist: 1 }]);
  });

  test("squared Euclidean distances survive a write and vector filtering", async () => {
    const ns = namespace();
    await ns.write({
      upsert_columns: {
        id: ["a", "b", "c"],
        vector: [
          [0, 0],
          [3, 4],
          [1, 1],
        ],
      },
      distance_metric: "euclidean_squared",
    });
    const result = await ns.query({
      rank_by: ["vector", "kNN", [0, 0]],
      filters: ["id", "NotEq", "a"],
      limit: 2,
    });
    expect(result.rows?.map((row) => row.id)).toEqual(["c", "b"]);
    expect(result.rows?.[0].$dist).toBeCloseTo(2);
    expect(result.rows?.[1].$dist).toBeCloseTo(25);
  });

  test("text filters and per-region limits apply before the final ANN cutoff", async () => {
    const ns = await catalog();
    const { rows } = await ns.query({
      rank_by: ["vector", "ANN", [1, 0]],
      filters: [
        "Or",
        [
          ["title", "ContainsTokenSequence", "coral"],
          ["title", "ContainsAllTokens", "fjo", { last_as_prefix: true }],
        ],
      ],
      limit: { total: 2, per: { attributes: ["region"], limit: 1 } },
      compute_attributes: { coverDistance: ["cover", "VectorDist", [0, 0, 1]] },
    });
    // The island repeats the reef's region. The glacier fails the text filter.
    expect(rows).toEqual([
      { id: 10, $dist: 0, coverDistance: 2 },
      { id: 4, $dist: 2, coverDistance: 1 },
    ]);
  });

  test("named and default vectors have distinct dimensions and scores", async () => {
    const ns = await catalog();
    const { results } = await ns.multiQuery({
      queries: [
        { rank_by: ["cover", "kNN", [0, 0, 1]], limit: 1, include_attributes: ["cover", "vector"] },
        {
          rank_by: ["id", "desc"],
          limit: 1,
          compute_attributes: {
            coverDistance: ["cover", "VectorDist", [0, 0, 1]],
            distance: ["vector", "VectorDist", [1, 0]],
          },
        },
        {
          rank_by: ["title", "BM25", "island"],
          limit: 1,
          compute_attributes: { distance: ["cover", "VectorDist", [0, 0, 1]] },
        },
      ],
    });
    expect(results[0].rows).toEqual([{ id: 2, $dist: 0, cover: [0, 0, 1], vector: [0, 2] }]);
    expect(results[1].rows).toEqual([{ id: 10, coverDistance: 2, distance: 0 }]);
    expect(results[2].rows).toEqual([{ id: 2, $dist: expect.any(Number), distance: 0 }]);
  });

  test("weighted reciprocal rank fusion deduplicates results before pagination", async () => {
    const ns = await catalog();
    const { results } = await ns.multiQuery({
      queries: [
        { rank_by: ["vector", "ANN", [1, 0]], limit: 2 },
        { rank_by: ["title", "BM25", "island"], limit: 2 },
      ],
      rerank_by: ["RRF", { weights: [1, 2], rank_constant: 1 }],
      limit: 1,
      offset: 1,
    });
    // The shared island result comes first. The reef appears only in the vector list.
    expect(results).toEqual([{ rows: [{ id: 10, $dist: 0.5 }] }]);
  });

  test("query plans and exact recall with explicit ground truth", async () => {
    const ns = await catalog();
    const plan = await ns.explainQuery({ rank_by: ["id", "desc"], limit: 1 });
    expect(plan.plan_text).toContain("PostgreSQL");
    const named = await ns.explainQuery({ rank_by: ["cover", "ANN", [0, 0, 1]], limit: 1 });
    expect(named.plan_text).toMatch(/pgvector/i);
    const sample = await ns.recall({
      rank_by: ["cover", "ANN", [0, 0, 1]],
      top_k: 1,
      include_ground_truth: true,
    });
    expect(sample.ground_truth?.[0].nearest_neighbors).toEqual([
      { id: 2, $dist: 0, cover: [0, 0, 1] },
    ]);
    const result = await ns.recall({
      rank_by: ["vector", "ANN", [1, 0]],
      top_k: 2,
      include_ground_truth: true,
    });
    expect(result.avg_ann_count).toBe(2);
    expect(result.avg_exhaustive_count).toBe(2);
    expect(result.avg_recall).toBe(1);
    expect(result.ground_truth?.[0].query_vector).toEqual([1, 0]);
    expect(result.ground_truth?.[0].nearest_neighbors[0].vector).toEqual([1, 0]);
    expect(result.ground_truth?.[0].nearest_neighbors.map(({ id, $dist }) => [id, $dist])).toEqual([
      [10, 0],
      [2, 1],
    ]);
  });

  test("malformed subqueries reject the whole request even when a filter matches nothing", async () => {
    const ns = await catalog();
    await expect(
      ns
        .multiQuery({
          queries: [
            { rank_by: ["id", "asc"], limit: 1 },
            { rank_by: ["vector", "ANN", [1]], filters: ["id", "Eq", 999], limit: 1 },
          ],
        })
        .asResponse(),
    ).rejects.toMatchObject({ status: 400 });
  });
});
