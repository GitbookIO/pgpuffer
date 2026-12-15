# Turbopuffer compatibility

pgpuffer implements a subset of the Turbopuffer JSON HTTP API for tests and on-premises deployments. For cloud deployments, we recommend [hosted Turbopuffer](https://turbopuffer.com). Integration tests use `@turbopuffer/turbopuffer` 2.14.0. The links below point to the upstream interface.

**PostgreSQL with pgvector is required.** Run `pgpuffer migrate` before starting the service. Startup checks the schema version and availability of the `vector` type without changing the database. See [Contributing](CONTRIBUTING.md#database-migrations) for setup details.

## Endpoints

| Method    | Path                                                             | Behavior                                                                                                   |
| --------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| GET       | `/v1/namespaces`                                                 | [List](https://turbopuffer.com/docs/namespaces) by literal prefix with cursor pagination, 1–1,000 per page |
| POST      | `/v2/namespaces/:name`                                           | [Write](https://turbopuffer.com/docs/write), create, branch or copy                                        |
| DELETE    | `/v2/namespaces/:name`                                           | Delete a namespace and release its storage                                                                 |
| GET       | `/v2/namespaces/:name/metadata`, `/v1/namespaces/:name/metadata` | Schema, counts, timestamps and index state                                                                 |
| PATCH     | `/v1/namespaces/:name/metadata`                                  | Toggle `read_only`                                                                                         |
| GET, POST | `/v1/namespaces/:name/schema`                                    | Read or update the [schema](https://turbopuffer.com/docs/schema)                                           |
| POST      | `/v2/namespaces/:name/query`                                     | [Query](https://turbopuffer.com/docs/query), multi-query, aggregation and reciprocal rank fusion           |
| POST      | `/v2/namespaces/:name/explain_query`                             | Validate a query and describe its local execution path                                                     |
| GET       | `/v1/namespaces/:name/hint_cache_warm`                           | Acknowledge the hint. PostgreSQL controls caching                                                          |
| POST      | `/v1/namespaces/:name/_debug/recall`                             | Sample up to 100 dense queries, optionally return exact neighbors                                          |

Send UTF-8 JSON with identity or gzip encoding. Responses are uncompressed JSON. The service accepts up to 64 MiB per request, including after decompression. API errors use `{"status":"error","error":"..."}`. Unsupported parameters usually produce HTTP 400. A missing namespace or unknown route returns HTTP 404.

## Writes and branches

- The first upsert creates the namespace. Use `create_namespace: true` and a declared `schema.id` for an empty namespace. Use `false` to require an existing one.
- Row and column upserts replace documents. Patches retain other attributes and cannot alter vectors. Missing IDs are skipped for patches and deletes. Each explicit ID may appear only once across a write.
- Per-document conditions evaluate against existing values and can use `{"$ref_new":"field"}`. New IDs are always inserted. `return_affected_ids` reports successful changes.
- Filter deletes run first, followed by filter patches and explicit ID operations. All changes commit together. The partial-operation flags and `rows_remaining` support batches of 50,000 filter patches or 5 million filter deletions. Available memory can impose much smaller practical limits.
- [Branching](https://turbopuffer.com/docs/branching) accepts `branch_from_namespace` as a name or `{"source_namespace":"..."}`. The destination must be absent or empty and writable. The source schema, read-only flag and current documents form an atomic snapshot. Later changes on either side are isolated.
- `copy_from_namespace` makes a synchronous, independent physical copy in the same database. Cross-region and cross-organization copies, operation polling and background jobs are unsupported.
- Read-only namespaces reject document and schema writes with HTTP 403. Metadata updates and namespace deletion remain available.

## Data types

| Feature   | Behavior                                                                                                                                                                                     |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Names     | 1–128 ASCII letters, digits, dots, underscores or hyphens. Standalone `.` and `..` are excluded                                                                                              |
| IDs       | String up to 64 UTF-8 bytes, nonnegative safe integer, or explicitly declared lowercase UUID                                                                                                 |
| Scalars   | `string`, `int`, `uint`, `float`, `bool`, `datetime`, `uuid`, base64 `bytes`                                                                                                                 |
| Arrays    | Array types such as `[]string`, `[]int` and `[]datetime`. Arrays of bytes are unsupported                                                                                                    |
| Vectors   | Up to eight fixed-size `[N]f32`, `[N]f16` or `[N]i8` attributes, with 1–10,752 dimensions. JSON floats or little-endian float32 base64                                                       |
| Inference | Infers ordinary attributes and the default `vector` field. Declare named vectors and special types in the schema. Untyped empty arrays default to `[]string` if no other row supplies a type |

Integers must fit JavaScript's safe integer range. Declare floating-point fields explicitly when early examples are integers. Dates use UTC millisecond precision. PostgreSQL text excludes NUL and malformed Unicode. Attribute names that collide with JavaScript object prototype properties are reserved.

All vector attributes must be present on every upsert. Specify `distance_metric` on the first vector write, or configure the metric in `ann`. Named vectors can have different dimensions. All vectors in a namespace share one distance metric. The metric and vector definitions are fixed for the lifetime of the namespace. Updating indexing settings is synchronous. Renaming, dropping or changing the type of an existing attribute requires export and reimport.

PostgreSQL stores each vector in a native `vector` column in `pgpuffer.vectors`. This applies to the default `vector` field and every named vector. The documents table stores the ID and remaining attributes in JSONB. The declared `f16` and `i8` formats use the same float32 storage as `f32`.

## Queries

| Capability     | Supported behavior                                                                                                                                                                            |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dense search   | `ANN` and `kNN` use exhaustive cosine distance or squared Euclidean distance. Lower is better. A zero vector has cosine distance 1                                                            |
| Full text      | [BM25](https://turbopuffer.com/docs/fts), `last_as_prefix`, `Sum`, `Max`, `Product`, numeric attributes, filter boosts, `Dist`, `Decay` and `Saturate`                                        |
| Filters        | `And`, `Or`, `Not`, `Eq`, `NotEq`, `In`, `NotIn`, `Lt`, `Lte`, `Gt`, `Gte`, corresponding `Any` comparisons, `Contains`, `ContainsAny`, `Glob`, `IGlob` and negated membership and glob forms |
| Text filters   | `ContainsTokenSequence`, `ContainsAllTokens`, `ContainsAnyToken` and `Fuzzy` with edit distance thresholds                                                                                    |
| Order and page | Sort by up to eight scalar fields, `top_k` or `limit`, `limit.per`, `offset`. Default 10 ranked results. Limit plus offset may not exceed 10,000                                              |
| Projections    | `id` and, for scored results, `$dist`. `include_attributes`, `exclude_attributes`, float or base64 vector output, computed filters, scores, `VectorDist` and `Highlight`                      |
| Aggregates     | `Count`, `Sum`, `Avg`, `Min`, `Max`, `ApproxPercentile` with exact interpolation, scalar `group_by` and one `ForEachUnique` array expansion                                                   |
| Hybrid         | Up to 16 queries in one repeatable-read snapshot. Optional weighted `RRF` combines ranked lists. Put consistency and vector encoding at the top level                                         |

Missing attributes compare as null and sort first in ascending order. Ties use ascending ID. Export documents with `rank_by: ["id","asc"]`, `include_attributes: true` and a subsequent `["id","Gt",lastId]` filter. Branch first when the export must see a stable snapshot across pages.

For [highlighting](https://turbopuffer.com/docs/fts#highlighting), add `["Highlight", "content", { "include_offsets": "utf-16" }]` to `compute_attributes` under the desired response key. Each fragment contains `text` and, when offsets are requested, absolute half-open `fragment_range` and `match_ranges`. Repeated matches get separate ranges. For overlapping fuzzy matches, pgpuffer prefers fewer edits, then the length closest to the query. Array values are joined with newlines before splitting and measuring offsets.

## Query execution

PostgreSQL computes all dense vector distances with pgvector, including `ANN`, `kNN`, computed `VectorDist` attributes and recall queries. For vector ranking, PostgreSQL also applies per-group limits before the final page cutoff. Complex text, glob or fuzzy predicates may require Bun to select eligible IDs first. Use `explainQuery` to see the execution path for a particular request.

Both nearest-neighbor operators perform an exact search, so latency grows with the number of eligible vectors. There is no approximate index. The recall endpoint compares exact results and reports 1.

PostgreSQL handles simple sorts, counts and scalar predicates. Bun evaluates BM25, complex ordering and grouped aggregations. These queries and filter-based writes can load the entire namespace's non-vector attributes into memory. Size the service for the largest namespace and the number of simultaneous scans.

## Differences to plan for

- **Relevance.** BM25 uses namespace document frequencies. Tokenization, stopwords, fuzzy matches and highlights approximate the hosted engine. Word tokenizer versions use `Intl.Segmenter`. English stemming and stopword removal, ASCII folding, whitespace and pre-tokenized arrays are supported. Fuzzy queries are limited to 512 UTF-16 code units. Use ranking assertions with representative fixtures and allow floating-point tolerance.
- **Consistency and accounting.** Both consistency modes read committed snapshots. The index is immediately up to date. Backpressure hints have no effect. Billable bytes are zero. Cache fields are placeholders. Logical size counts the JSONB text size plus four bytes per vector component. Encryption mode `default` delegates protection to the operator.
- **Out of scope.** Native embeddings, model reranking, sparse and late-interaction vectors, regex indexes, specialized language tokenizers, sharding, pinning, customer-managed keys, cloud administration and per-namespace credentials.
