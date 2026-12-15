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

The [release workflow](.github/workflows/release.yml) runs CI on the tip of each push to `main` and on published GitHub Releases. Pull requests and pushes to other branches only run CI.

| Trigger                                                           | npm version                                                      | npm tag  |
| ----------------------------------------------------------------- | ---------------------------------------------------------------- | -------- |
| Push to `main`                                                    | Package version plus the short commit SHA, e.g. `0.1.0-5f54c23d` | `main`   |
| Published GitHub Release                                          | Version in `package.json`                                        | `latest` |
| Published GitHub prerelease or a version with a prerelease suffix | Version in `package.json`                                        | `next`   |

Use `bun add pgpuffer@main` to try the latest build from `main`. To reproduce a particular build, install its exact version, for example `bun add pgpuffer@0.1.0-5f54c23d`. The suffix uses the first eight characters of the commit SHA. If all eight are digits and the first is zero, the workflow adds a `g` prefix to keep the version valid under SemVer.

A push with multiple commits produces one prerelease for its tip. If `main` advances during CI, the older run skips publishing. Reruns skip versions already on npm. The workflow changes the version only in its publishing checkout and creates no Git tag or GitHub Release for these builds.

For a GitHub Release, the tag must match `v` plus the version in `package.json`, such as `v0.1.0`. The workflow keeps the original package version.

Only the npm publishing job has `id-token: write`. It authenticates through GitHub Actions OIDC without a stored npm token.

### Configure npm trusted publishing

1. For a new package name, publish the first version interactively with npm and 2FA before enabling automated releases for subsequent versions. If the first version is already [staged](https://docs.npmjs.com/staged-publishing/), verify its contents and approve it on npm. A pending stage reserves that version. **Rejecting the only staged version can remove the package placeholder and [block publication for 24 hours](https://docs.npmjs.com/policies/unpublish/).** Use a new version for the next automated release.
2. In the npm package settings, add [GitHub Actions as a trusted publisher](https://docs.npmjs.com/trusted-publishers/). Enter the owner and repository, use `release.yml` as the workflow filename and leave the environment blank. Allow `npm publish`.
3. Complete the first successful OIDC publish within 48 hours of creating the trust configuration. If it expires, recreate it. The workflow sets the package repository URL from the GitHub repository for provenance.

## Where to start

- `src/index.ts` owns the Bun server, request limits, authentication and shutdown. Each operation in `src/api/` validates its request with Zod before opening a transaction.
- `src/documents/schema.ts` and `src/documents/write.ts` normalize documents and prepare atomic changes. The first step identifies explicit IDs, so a point write only needs to read those rows.
- `src/db/` contains the connection pool, schema, migrations and storage operations. `pgpuffer.documents` stores scalar and array attributes in JSONB. Every default or named vector has one native pgvector row in `pgpuffer.vectors` keyed by bucket, document ID and attribute.
- `src/search/` implements query planning, ranking, projections and aggregation. PostgreSQL computes all vector distances, including `VectorDist` on text results. For complex filters, Bun can supply candidate IDs to PostgreSQL. `src/documents/filters.ts` and `src/documents/text.ts` provide predicate and tokenization logic.

## Storage invariants

A namespace maps each populated hash slot to one bucket. Every document in a bucket belongs to the same slot. A branch initially shares all buckets with its parent. Before modifying a shared bucket, detach the writer's slot and copy both documents and vectors in the same transaction. Insert documents before their vectors to satisfy the foreign key. Deleting a document cascades to its vectors. Deleting a namespace reclaims only buckets with no remaining references. Changes to the ID hash or slot count require a storage migration.

Writers take transaction-scoped advisory locks on namespace names before reading metadata. Take multiple name locks in stable order. Acquire the family lock before detaching or reclaiming buckets. Use read committed isolation for writers so a transaction that waited on a lock sees the preceding commit. Readers use repeatable read so schema, links and documents come from one snapshot.
