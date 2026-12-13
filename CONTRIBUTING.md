# Contributing to pgpuffer

## Run from source

The reference setup uses Bun 1.4.4 and PostgreSQL 17 with pgvector. From the repository root, start the development database, apply the migrations and run the server.

```sh
bun install --frozen-lockfile
docker compose up --wait db
export DATABASE_URL=postgres://pgpuffer:pgpuffer@127.0.0.1:5433/pgpuffer
bun run migrate
bun run dev
```

## Code quality and tests

Run `bun run check` before submitting a change. It checks formatting, lint, and types, then runs the tests. CI runs the same checks and treats lint warnings as failures.

| Command                | Purpose                                          |
| ---------------------- | ------------------------------------------------ |
| `bun run format`       | Apply Oxfmt to the repository                    |
| `bun run format:check` | Check formatting without modifying files         |
| `bun run lint`         | Check source and tests with Oxlint               |
| `bun run lint:fix`     | Apply automatic lint fixes                       |
| `bun run typecheck`    | Check TypeScript                                 |
| `bun test`             | Run unit tests and any enabled integration tests |

The SDK and HTTP integration tests migrate `PGPUFFER_TEST_DATABASE_URL` automatically. They start a local service, use unique namespace prefixes and remove the namespaces they create. Create a dedicated test database once per local Compose volume.

```sh
docker compose exec db createdb -U postgres pgpuffer_tests
export PGPUFFER_TEST_DATABASE_URL=postgres://postgres:local-admin@127.0.0.1:5433/pgpuffer_tests
bun run check
```

For API changes, include a focused unit test and an SDK or HTTP integration test. Exercise vector ranking against PostgreSQL. Cover empty inputs, nulls, invalid requests and branch isolation where applicable. Update [the compatibility guide](COMPATIBILITY.md) for intentional differences from upstream.

## Database migrations

Drizzle ORM uses the `postgres-js` driver. The database server must have pgvector installed. The initial migration enables the `vector` extension if needed. If the migration role lacks that privilege, ask the database administrator to enable it first.

Run `bun run migrate` from source or `pgpuffer migrate` from the installed CLI with `DATABASE_URL` set. Run migrations separately from the service. At startup, `pgpuffer serve` performs read-only checks for the migration version and the `vector` type. The service role needs to read `pgpuffer.__drizzle_migrations`, resolve `vector` through its search path and read and write application data.

Use a direct or session-pooled database connection for migrations. A PostgreSQL session advisory lock serializes concurrent migration jobs.

To change the database layout, edit `src/db/schema.ts`, then generate and review a migration.

```sh
bun run db:generate --name=add_search_field
bun run migrate
```

The generation script runs `drizzle-kit generate`. Commit the SQL in `src/db/migrations/` and the matching journal and snapshots in `src/db/migrations/meta/`. Add a new migration for changes to a released schema.

## Publishing a release

The [release workflow](.github/workflows/release.yml) starts when a maintainer publishes a GitHub Release. It runs CI against the tagged commit and checks that the tag matches `v` plus the version in `package.json`, such as `v0.1.0`. After both checks pass, the npm and Docker Hub jobs run independently. Ordinary pushes and pull requests only run CI.

Configure these values in the repository's GitHub Actions settings before the first release.

| Name                  | Type     | Purpose                                                                                      |
| --------------------- | -------- | -------------------------------------------------------------------------------------------- |
| `NPM_TOKEN`           | Secret   | Granular npm token authorized to publish `pgpuffer` from CI. Use this for the first release. |
| `DOCKERHUB_USERNAME`  | Variable | Docker Hub login and default image namespace                                                 |
| `DOCKERHUB_NAMESPACE` | Variable | Optional organization or namespace that owns the `pgpuffer` image                            |
| `DOCKERHUB_TOKEN`     | Secret   | Docker Hub access token with write access to the image repository                            |

After the first release, configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for the GitHub owner and repository. Use `release.yml` as the calling workflow filename and allow `npm publish`. Remove `NPM_TOKEN` once trusted publishing is in place. The workflow derives the npm repository URL from the GitHub repository.

The [npm job](.github/workflows/publish-npm.yml) publishes the public Bun package. The [Docker job](.github/workflows/publish-docker.yml) pushes `<namespace>/pgpuffer` for Linux amd64 and arm64 with a version tag such as `0.1.0`. Both registries use `latest` for stable releases and `next` for GitHub prereleases or versions containing a prerelease suffix. If one publish fails, rerun only the failed jobs.

## Where to start

- `src/index.ts` owns the Bun server, request limits, authentication and shutdown. Each operation in `src/api/` validates its request with Zod before opening a transaction.
- `src/documents/schema.ts` and `src/documents/write.ts` normalize documents and prepare atomic changes. The first step identifies explicit IDs, so a point write only needs to read those rows.
- `src/db/` contains the connection pool, schema, migrations and storage operations. `pgpuffer.documents` stores scalar and array attributes in JSONB. Every default or named vector has one native pgvector row in `pgpuffer.vectors` keyed by bucket, document ID and attribute.
- `src/search/` implements query planning, ranking, projections and aggregation. PostgreSQL computes all vector distances, including `VectorDist` on text results. For complex filters, Bun can supply candidate IDs to PostgreSQL. `src/documents/filters.ts` and `src/documents/text.ts` provide predicate and tokenization logic.

## Storage invariants

A namespace maps each populated hash slot to one bucket. Every document in a bucket belongs to the same slot. A branch initially shares all buckets with its parent. Before modifying a shared bucket, detach the writer's slot and copy both documents and vectors in the same transaction. Insert documents before their vectors to satisfy the foreign key. Deleting a document cascades to its vectors. Deleting a namespace reclaims only buckets with no remaining references. Changes to the ID hash or slot count require a storage migration.

Writers take transaction-scoped advisory locks on namespace names before reading metadata. Take multiple name locks in stable order. Acquire the family lock before detaching or reclaiming buckets. Use read committed isolation for writers so a transaction that waited on a lock sees the preceding commit. Readers use repeatable read so schema, links and documents come from one snapshot.
