# API tests

End-to-end tests for the API. They call the Hono app directly, against a local Sui network and a throwaway Postgres database per test file.

## Running

From `api/`, start a local Sui network with the script CI uses. It keeps two epochs of history, so a network left running for over an hour still serves the tests' transactions (plain `sui start --force-regenesis` prunes them after about an hour).

```bash
sh ../e2e/start-localnet.sh 9000 9123
```

```bash
bun test:e2e
```

The files run across 4 worker processes (`--parallel`, which needs bun 1.4 or later; run `bun upgrade`). A worker runs several files, but `--parallel` implies `--isolate`, a fresh module registry per file. The tests need that, since every file points `src/db` at its own database via `mock.module`, so don't add `--no-isolate`. The cap keeps the pg pools, up to 10 connections each, under Postgres's default limit of 100. `bun test ./test/<file>` still runs a single file.

Set `TEST_DATABASE_URL` to a Postgres server you can create databases on (defaults to `postgresql://localhost:5432/postgres`).

## Indexer tests (`alias-indexer*.test.ts`)

Each file runs an indexer inside the test process and lets it fill from checkpoint 0, so the network must still keep all its history: started with the script above, less than two epochs (two hours) ago. The node must also serve filtered transaction streams: Sui 1.85.2 does, 1.81.1 does not.

`alias-indexer-graphql.test.ts` covers the first fill from GraphQL, as on mainnet and testnet, and is skipped without `SUI_GRAPHQL_URL_localnet`. Create an empty database for Sui's own indexer and start the network with GraphQL, in place of the last line of the script above, then run the file:

```bash
createdb sui_indexer
sui start --network.config ../e2e/.cache/localnet --fullnode-rpc-port 9000 --with-faucet=9123 \
  --with-indexer=postgresql://$USER@localhost:5432/sui_indexer \
  --with-consistent-store=127.0.0.1:9324 --with-graphql=127.0.0.1:9325

SUI_GRAPHQL_URL_localnet=http://127.0.0.1:9325/graphql \
  bun test ./test/alias-indexer-graphql.test.ts
```

## Migration tests (`migrations/`)

`migrations/migration-safety.test.ts` needs Postgres only, no Sui network. CI runs it in the `migration-test` job; locally:

```bash
bun test:migrations   # uses TEST_DATABASE_URL, default postgresql://localhost:5432/postgres
```

- **Upgrade path**, one test per case in `migrations/cases.ts`: create a scratch database, apply migrations up to the baseline, seed rows with plain SQL in the old schema, apply the target migration with drizzle's migrator, and check that every seeded row is unchanged under the new names, plus the case's own checks.
- **Empty path**: apply every migration to an empty database and compare tables, columns, keys, check constraints and indexes with the latest drizzle snapshot.

Scratch databases are dropped whether the test passes or fails. When you add a migration, add a case with the previous migration as the baseline. `bun test:e2e` runs only `test/*.test.ts`, so it does not pick these up.

## Legacy contract test (`legacy-contract.test.ts`)

Drives the legacy routes and compares the normalized responses with `golden/legacy-contract.json`. The legacy routes are frozen, so a failure means a legacy response changed. If the change is intended, regenerate the fixture and commit the diff with the change:

```bash
UPDATE_GOLDEN=1 bun test ./test/legacy-contract.test.ts
```

See `golden/README.md` for what is normalized and when not to regenerate.

## `/v1` contract test (`v1-contract.test.ts`)

Drives every `/v1` route and compares the normalized responses with `contract/v1-contract.json`. `/v1` is not frozen, so a failure means a `/v1` response changed. If the change is intended, regenerate the fixture and commit the diff with the change:

```bash
UPDATE_CONTRACT=1 bun test ./test/v1-contract.test.ts
```

See `contract/README.md` for what is normalized.

## OpenAPI spec snapshot (`openapi/`)

`openapi/v1-spec.test.ts` generates the `/v1` spec from the routes and compares it with `api/openapi/v1.json`. It needs neither Postgres nor the Sui network, but it reads the schemas from the built SDK, so run `bun run build:sdk` from the root first; CI runs it in the `openapi-check` job. A failure means a `/v1` route or schema changed. If the change is intended, regenerate the snapshot and commit the diff with the change:

```bash
UPDATE_OPENAPI=1 bun test:openapi
```

## Writing tests

Each file calls `setupSharedTestEnvironment()`, and each test starts from `createTestApp()`, which empties the database. `ApiTestFramework` (in `framework/`) sets up sessions, users and multisigs; `TestSession.client` is a `SagatClient` that keeps the session cookie like a browser would.
