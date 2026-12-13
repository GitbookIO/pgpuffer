import { strict as assert } from "node:assert";
import Turbopuffer from "@turbopuffer/turbopuffer";

// This example always targets the local Compose stack.
const client = new Turbopuffer({
  baseURL: `http://127.0.0.1:${process.env.PGPUFFER_PORT ?? "8080"}`,
  apiKey: process.env.PGPUFFER_API_KEY ?? "local-test-key",
  region: null,
  telemetry: false,
  maxRetries: 0,
});
const seed = `books-${crypto.randomUUID()}`;
const books = client.namespace(seed);
const draft = client.namespace(`${seed}-draft`);

try {
  await books.write({
    distance_metric: "cosine_distance",
    schema: { title: { type: "string", full_text_search: true } },
    upsert_rows: [
      { id: 1, title: "Pacific tides", vector: [1, 0] },
      { id: 2, title: "Deep ocean currents", vector: [0, 1] },
    ],
  });
  await draft.branchFrom({ source_namespace: seed });
  await draft.write({ patch_rows: [{ id: 2, title: "Atlantic tides" }] });

  const text: Parameters<typeof books.query>[0] = {
    rank_by: ["title", "BM25", "tides"],
    top_k: 5,
    include_attributes: ["title"],
  };
  const { results } = await draft.multiQuery({
    queries: [
      { rank_by: ["vector", "ANN", [0, 1]], top_k: 1, include_attributes: ["title"] },
      text,
    ],
  });
  assert.equal(results[0].rows?.[0].title, "Atlantic tides");
  assert.equal(results[1].rows?.length, 2);
  assert.equal((await books.query(text)).rows?.length, 1);
  console.log("The draft matches both books. The source still matches just one.");
} finally {
  for (const ns of [draft, books]) if (await ns.exists()) await ns.deleteAll();
}
