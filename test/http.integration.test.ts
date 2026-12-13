import { test, expect } from "bun:test";
import { integration } from "./integration";

integration("HTTP service", ({ client, namespace, prefix, url, apiKey }) => {
  test("liveness and database readiness are public, API requests require a valid token", async () => {
    for (const path of ["/healthz", "/readyz"]) {
      expect((await fetch(new URL(path, url()))).status).toBe(200);
      expect((await fetch(new URL(path + "?unknown=1", url()))).status).toBe(400);
    }
    const endpoint = new URL("/v1/namespaces", url());
    for (const authorization of ["", "Bearer incorrect"]) {
      const res = await fetch(endpoint, { headers: { authorization } });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ status: "error", error: expect.any(String) });
    }
  });

  test("bad JSON, gzip and invalid paths fail without creating data", async () => {
    const send = async (data: string, encoding = "identity", name = prefix + "bad") => {
      const response = await fetch(new URL("/v2/namespaces/" + name, url()), {
        method: "POST",
        body: data,
        headers: { authorization: "Bearer " + apiKey, "content-encoding": encoding },
      });
      expect(await response.json()).toMatchObject({ status: "error" });
      return response.status;
    };
    expect(await send("{")).toBe(400);
    expect(await send("[]")).toBe(400);
    expect(await send("oops", "gzip")).toBe(400);
    expect(await send("{}", "unsupported")).toBe(415);
    expect(await send("{}", "identity", "bad%2Fname")).toBe(400);
    expect(await namespace("bad").exists()).toBe(false);
  });

  test("literal prefix pagination through the SDK and gzip writes", async () => {
    for (const id of ["list_b", "list_a", "list_z", "listX"]) {
      await namespace(id).write({ upsert_rows: [{ id: "document", text: "Hello".repeat(4096) }] });
    }
    const ids = [];
    for await (const ns of client().namespaces({ prefix: prefix + "list_", page_size: 1 }))
      ids.push(ns.id);
    expect(ids).toEqual(["list_a", "list_b", "list_z"].map((id) => prefix + id));
    expect((await namespace("list_b").hintCacheWarm()).status).toBe("ACCEPTED");
  });

  test("invalid request shapes return 400 before looking up or creating a namespace", async () => {
    const name = prefix + "validation";
    const v1 = `/v1/namespaces/${name}`;
    const v2 = `/v2/namespaces/${name}`;
    const invalid: [string, string, unknown?][] = [
      ["GET", "/v1/namespaces?page_size=1001"],
      ["GET", "/v1/namespaces?page_size=1&page_size=2"],
      ["GET", "/v1/namespaces?cursor=???"],
      ["GET", v1 + "/schema?unknown=1"],
      ["GET", v1 + "/hint_cache_warm?unknown=1"],
      ["GET", v2 + "/metadata?unknown=1"],
      ["DELETE", v2 + "?unknown=1"],
      ["PATCH", v1 + "/metadata", { read_only: "true" }],
      ["POST", v1 + "/schema", { title: { filterable: 1 } }],
      ["POST", v2, { upsert_rows: [{ title: "missing id" }] }],
      ["POST", v2, { patch_columns: { id: [1], title: "not a column" } }],
      ["POST", v2, { copy_from_namespace: { source_namespace: "bad/name" } }],
      ["POST", v2, { branch_from_namespace: "source", deletes: [1] }],
      ["POST", v2, { branch_from_namespace: "a", copy_from_namespace: "b" }],
      ["POST", v2 + "/query", { rank_by: ["id", "desc"], rerank_by: { model: "fake" } }],
      [
        "POST",
        v2 + "/query",
        {
          aggregate_by: { n: ["Count"] },
          compute_attributes: { d: ["vector", "VectorDist", [1]] },
        },
      ],
      ["POST", v2 + "/query", { rank_by: ["id", "asc"], top_k: "1" }],
      ["POST", v2 + "/query", { queries: [{ rank_by: ["id", "asc"] }, { filters: [] }] }],
      ["POST", v2 + "/explain_query", { aggregate_by: "count" }],
      ["POST", v1 + "/_debug/recall", { num: -1 }],
    ];
    for (const [method, path, body] of invalid) {
      const response = await fetch(new URL(path, url()), {
        method,
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status, `${method} ${path}`).toBe(400);
      expect(await response.json()).toMatchObject({ status: "error", error: expect.any(String) });
    }
    expect(await namespace("validation").exists()).toBe(false);
  });
});
