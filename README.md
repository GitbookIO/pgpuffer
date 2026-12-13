# pgpuffer

pgpuffer is a Bun service that implements the main Turbopuffer HTTP APIs on **PostgreSQL with pgvector**. Change the endpoint in your existing SDK to run tests or deploy on premises.

> **Use hosted [Turbopuffer](https://turbopuffer.com) whenever you can.** We recommend pgpuffer only for tests and on-premises environments where the hosted service is unavailable. Keep using Turbopuffer for cloud deployments.

pgpuffer supports **copy-on-write namespace branches**, atomic document writes, vector search, BM25, filters, aggregations, and hybrid queries. PostgreSQL ranks vectors exhaustively. Text ranking and some complex filters load document attributes into Bun. These choices suit fixtures and modest datasets. See the [compatibility guide](COMPATIBILITY.md) for supported operations and differences in behavior.

## Quick start

From a checkout with Docker Compose installed, run

```sh
docker compose up --build --wait
curl -fsS http://127.0.0.1:8080/readyz
```

Compose starts PostgreSQL 17 with pgvector on loopback port 5433, runs a one-off migration job, then starts pgpuffer on loopback port 8080. The development API key is `local-test-key`. Override the ports with `PGPUFFER_PORT` and `PGPUFFER_DB_PORT`. Run `docker compose down` to stop the stack. The named volume retains your data.

Try a write and a search with curl.

```sh
url=http://127.0.0.1:8080/v2/namespaces/books
auth='Authorization: Bearer local-test-key'

curl -fsS "$url" -H "$auth" --json '{
  "distance_metric": "cosine_distance",
  "schema": {"title": {"type": "string", "full_text_search": true}},
  "upsert_rows": [
    {"id": 1, "title": "Pacific tides", "vector": [1, 0]},
    {"id": 2, "title": "Deep ocean currents", "vector": [0, 1]}
  ]
}'

curl -fsS "$url/query" -H "$auth" --json '{
  "rank_by": ["vector", "ANN", [0, 1]],
  "include_attributes": ["title"],
  "top_k": 1
}'
```

The nearest book is `Deep ocean currents` with `$dist` equal to zero.

## Use the official SDK

The [TypeScript SDK](https://github.com/turbopuffer/turbopuffer-typescript) accepts an explicit base URL. Set `region: null` when overriding it, even if your cloud configuration normally supplies a region. Use a separate local API key.

```ts
import Turbopuffer from "@turbopuffer/turbopuffer";

const client = new Turbopuffer({
  baseURL: "http://127.0.0.1:8080",
  apiKey: "local-test-key",
  region: null,
  telemetry: false,
});

const books = client.namespace("books");
const { rows } = await books.query({
  rank_by: ["title", "BM25", "ocean"],
  include_attributes: ["title"],
  top_k: 5,
});
console.log(rows);
```

You can also configure the SDK with `TURBOPUFFER_BASE_URL` and `TURBOPUFFER_API_KEY` and unset `TURBOPUFFER_REGION` for local runs. Keep your existing region and credentials in cloud deployments. pgpuffer only accesses the configured PostgreSQL database.

## Branch a fixture per test

Seed a namespace once, then give each test an isolated branch. Branch creation copies the schema and up to 256 references in one transaction. It does not duplicate documents. A change on either side detaches only the affected groups of documents. Branches can have their own branches, and deleting the source leaves all descendants usable.

```ts
const draft = client.namespace(`draft-${crypto.randomUUID()}`);
await draft.branchFrom({ source_namespace: "books" });
try {
  await draft.write({ patch_rows: [{ id: 2, title: "Atlantic tides" }] });
  const result = await draft.query({
    rank_by: ["title", "BM25", "tides"],
    top_k: 10,
  });
  console.log(result.rows); // Both books match on the branch.
} finally {
  await draft.deleteAll();
}
```

A branch inherits the source's read-only setting. For a protected fixture, call `await draft.updateMetadata({ read_only: false })` before writing. Use `copyFrom` when you want a separate physical copy.

Run the [complete SDK example](examples/branch.ts) against the Compose stack with `bun install --frozen-lockfile && bun examples/branch.ts`. It creates and removes its own namespaces.

## Run the CLI

With the binary installed and `DATABASE_URL` set, apply the migrations before starting the service.

```sh
pgpuffer migrate
pgpuffer serve
```

To run from source with Bun 1.4.4 and the development database, use

```sh
docker compose up --wait db
bun install --frozen-lockfile
export DATABASE_URL=postgres://pgpuffer:pgpuffer@127.0.0.1:5433/pgpuffer
export PGPUFFER_API_KEY=local-test-key
bun run migrate
bun run start
```

| Option           | Environment        | Default                                     |
| ---------------- | ------------------ | ------------------------------------------- |
| `--database-url` | `DATABASE_URL`     | Required PostgreSQL URL                     |
| `--host`         | `PGPUFFER_HOST`    | `127.0.0.1` in the CLI, `0.0.0.0` in Docker |
| `--port`         | `PORT`             | `8080`                                      |
|                  | `PGPUFFER_API_KEY` | Optional on loopback, required elsewhere    |

Command-line flags override the environment. `--help` and `--version` work without a database. `SIGINT` and `SIGTERM` drain the HTTP server and close the connection pool.

### Database setup

PostgreSQL must have pgvector installed. The initial migration enables the `vector` extension and creates the `pgpuffer` schema. If the migration role lacks extension privileges, have a database administrator run `CREATE EXTENSION IF NOT EXISTS vector` in the target database first.

Run `pgpuffer migrate` before starting the server using a direct or session-pooled database connection. Drizzle records applied migrations in `pgpuffer.__drizzle_migrations`, so repeated runs are safe. The server checks the migration version and pgvector at startup. You can use separate migration and runtime roles as described in [Contributing](CONTRIBUTING.md#database-migrations).

### Embed in a Bun test

When the package is installed, use its `start` export to get an ephemeral port. In this repository import from `./src` instead.

```ts
import { migrate, start } from "pgpuffer";

const databaseUrl = process.env.TEST_DATABASE_URL!;
await migrate(databaseUrl); // Once in suite setup.
const service = await start({ databaseUrl, port: 0 });
try {
  // Pass service.url.origin as the SDK baseURL. Use a unique namespace per test.
} finally {
  await service.stop();
}
```

### Build and package

```sh
bun run build                  # Standalone executable for the build host
./dist/pgpuffer --version
bun pm pack                    # npm-compatible tarball with a Bun CLI
docker build -t pgpuffer .
```

The standalone executable bundles Bun and the SQL migrations. The npm package exposes the `pgpuffer` binary and requires Bun on the path. The image runs as a non-root user.

## Self-hosting

Provision a dedicated database and supply `DATABASE_URL` and `PGPUFFER_API_KEY` through your deployment's secret manager. The Compose credentials are for development. To use the built image with an existing PostgreSQL server reachable from Docker, run

```sh
docker run --rm -e DATABASE_URL pgpuffer migrate
docker run --rm -p 127.0.0.1:8080:8080 \
  -e DATABASE_URL -e PGPUFFER_API_KEY pgpuffer
```

- **Access** — One bearer key grants full access to every namespace, including deletion. Keep the service on a trusted network. Terminate TLS and enforce request and concurrency limits at your reverse proxy. Namespaces separate data within this trust boundary.
- **Health** — `GET /healthz` checks the HTTP process. `GET /readyz` runs a database probe. Both are unauthenticated.
- **Storage** — Back up the entire `pgpuffer` database schema together. Branches share data across namespaces. Storage encryption, replication and recovery are responsibilities of the PostgreSQL deployment.
- **Search** — Default and named embeddings live in a native `vector` column in `pgpuffer.vectors`. PostgreSQL computes all distances, ordering and limits for vector search, including requests using `ANN`. There is no approximate index. Complex filters can first select eligible IDs in Bun.
- **Capacity** — Each instance uses up to 10 database connections. Benchmark your largest namespace under realistic concurrency. Scans can consume several times the serialized data size in application memory. A large update immediately after branching may copy most of the namespace.

## Development

```sh
bun install --frozen-lockfile
bun run check
docker compose up --wait db
PGPUFFER_TEST_DATABASE_URL=postgres://pgpuffer:pgpuffer@127.0.0.1:5433/pgpuffer bun test
```

The default check runs Oxfmt, Oxlint, TypeScript and unit tests. Integration tests run when `PGPUFFER_TEST_DATABASE_URL` is set. They use random namespace prefixes and the official SDK against a real HTTP server. See [Contributing](CONTRIBUTING.md) for implementation notes and [release instructions](CONTRIBUTING.md#publishing-a-release).

pgpuffer is an independent project with no affiliation with Turbopuffer. Released under the [MIT license](LICENSE).
