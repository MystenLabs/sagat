To install dependencies:

```sh
bun install
```

To run:

```sh
bun run dev
```

To test:

```sh
bun test:e2e
```

open http://localhost:3000

## Sui nodes

`SUI_RPC_URL_<network>` is the gRPC node the API reads and writes through. Each call to it has a 5 s deadline.

`SUI_RPC_FALLBACK_URL_<network>` is optional. When set, a call whose node could not be reached (`UNAVAILABLE`) or did not answer in time (`DEADLINE_EXCEEDED`) is sent once more to this node, with its own deadline. Any other error is the node's answer and is not retried. The `endpoint` label of `rpc_request_duration_seconds` and `rpc_request_errors_total` says which node served or failed a call.

## Migrations

The API applies pending migrations from `drizzle/` when it starts, before it serves any request. Replicas that start together take turns on a Postgres advisory lock, so only one of them applies the migrations. If a migration fails, the API exits instead of serving an outdated schema.

- The database role must own the tables. DDL privileges are not enough: renaming a table requires ownership.
- Connect directly or through a session-mode pooler. The advisory lock is session-level and does not work behind a transaction-mode pooler (for example PgBouncer in transaction mode).
- Each migration statement waits at most 10 s for a table lock. A migration blocked by an open transaction fails with `canceling statement due to lock timeout` instead of stalling; the API exits and the next start tries again.
- If the database has tables but `drizzle.__drizzle_migrations` is missing or empty, startup stops with "The database has tables but no migration journal". The database was not built with drizzle migrations, and drizzle would try to run them all from the first one. Seed the journal with the migrations that are already applied, or run them manually, then start again.

To run migrations as a separate step instead, for example in a Kubernetes Job or init container with the production image, set `MIGRATE_ON_START=false` on the API and run:

```sh
DATABASE_URL=... bun dist/db/migrate-cli.js
```

From a source checkout, `bun run db:migrate:prod` does the same.

`MIGRATIONS_FOLDER` overrides where the migrations are read from. `bun db:migrate` (drizzle-kit) still works for local development.

## Indexer

A separate process that follows the chain. Its one kind, `alias`, keeps the mirror of every alias set on each supported network current, so the API does not read the chain for each stale account (see "Alias mirror and refresh" in `design/account-rotation.md`). The API works without it, and then reads the chain itself.

```sh
bun run dev:indexer                # on port 3002, from a source checkout
bun run dist/indexer/index.js      # built, in the API image
```

`bun run dev` does not start it.

- It does not apply migrations; the API does. Until then it stops with `database` and tries again.
- `SUPPORTED_NETWORKS` is required. `DATABASE_URL` and `SUI_RPC_URL_<network>` work as for the API, and so do the `DATABASE_POOL_*` settings. Its transaction stream, and the object reads that go with it, use `SUI_RPC_URL_<network>` only, never the fallback. It needs neither `JWT_SECRET` nor `CORS_ALLOWED_ORIGINS`.
- `SUI_GRAPHQL_URL_<network>` is optional and read for the first fill only. Mainnet and testnet default to Sui's public GraphQL. Without one, as on devnet and localnet by default, the first fill reads the node from checkpoint 0, so the node must still have all its history.
- `PORT` is where it serves `/health` and `/metrics`, 3000 by default.
- The node must serve filtered transaction streams: Sui 1.85.2 does, 1.81.1 does not.
- One instance covers all networks and is enough. A second one repeats its work: a set that is not newer than the mirror changes nothing, and both save to the same `indexer_state` row, where the last write stays.
- A first fill from GraphQL that is interrupted starts over. After that it continues from its saved token.
- The mirror holds the current alias set of every address that ever enabled aliases, not only of accounts. Queries on it must keep to accounts.

### Health

`GET /health` returns the overall `status`, and the state of each network with the time it entered it and the time of the last frame it recorded.

| Status    | Code | Meaning                                                                                            |
| --------- | ---- | -------------------------------------------------------------------------------------------------- |
| `ok`      | 200  | Every network is followed.                                                                         |
| `stalled` | 200  | A network is not followed: it is starting, or has stopped and keeps retrying. A restart is no fix. |
| `stuck`   | 503  | A network has not moved at all for 5 minutes, not even to retry. Restart the process.              |

### States

A stop is retried every 5 seconds, with the reason as the state and in the log, where a failure of GraphQL starts with `GraphQL:`. After the first stop or the first follow, the reason stays the state until the network is followed again; only a refill after `token_refused`, or after `history_unavailable` with a GraphQL URL, is shown. A second cause with the same reason is logged too. A stream the server ends is counted as a stop with reason `unavailable`, and becomes the state only if the next attempt fails too.

| State                    | Meaning                                                                                                      | What resolves it                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `starting`               | Connecting for the first time.                                                                               | Itself.                                                                                                              |
| `filling`                | Reading the whole history, as there is no saved token.                                                       | Itself.                                                                                                              |
| `catching_up`            | Reading what it missed while it was down.                                                                    | Itself.                                                                                                              |
| `following`              | Current.                                                                                                     | -                                                                                                                    |
| `unavailable`            | The node or GraphQL cannot be reached, or the node does not have an object version yet.                      | The server coming back, or a correct URL.                                                                            |
| `rate_limited`           | The node or GraphQL refuses more requests.                                                                   | Waiting, or a server with a higher limit.                                                                            |
| `server_error`           | The node or GraphQL failed or took too long.                                                                 | The server recovering.                                                                                               |
| `silent`                 | No frame for 30 s.                                                                                           | The node sending again, or another node.                                                                             |
| `node_behind`            | The node's newest checkpoint is over 60 s old.                                                               | The node catching up, or another node.                                                                               |
| `history_unavailable`    | The node no longer has the history or an object version. The indexer drops its state and refills.            | Itself, where the fill reads GraphQL. Otherwise set `SUI_GRAPHQL_URL_<network>`, or use a node with all its history. |
| `token_refused`          | The saved token cannot be read, or is from another chain or stream. The indexer drops its state and refills. | Itself.                                                                                                              |
| `wrong_network`          | The node or GraphQL is not of mainnet or testnet, as it should be. Nothing is read, dropped or written.      | A correct `SUI_RPC_URL_<network>` or `SUI_GRAPHQL_URL_<network>`.                                                    |
| `unreadable_transaction` | An alias transaction has no alias object, or not one in the known shape.                                     | A fix in the code, unless the server's answer was wrong. The log names the digest.                                   |
| `database`               | A query failed, ran over 20 s, or got no answer from the database in 30 s.                                   | The database coming back, or the migrations applied.                                                                 |
| `apply_failed`           | An account's mirror could not be updated.                                                                    | Itself when the account was locked. Otherwise see the log, which names the digest.                                   |
| `stream_error`           | Anything else.                                                                                               | See the log.                                                                                                         |

On SIGTERM it stops within 10 seconds, also when a query hangs.

### Metrics

Both processes serve `/metrics`. `indexer_*` metrics carry `kind` and `network`, the others `network`.

| Metric                                      | From    | Meaning                                                                                                                          |
| ------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `indexer_covered_through_timestamp_seconds` | Both    | Time through which everything the node had is recorded. Read from the database, so the API serves it while the indexer is down.  |
| `indexer_state`                             | Indexer | 1 for the current `state`, 0 for the others.                                                                                     |
| `indexer_last_frame_timestamp_seconds`      | Indexer | When a frame was last recorded, progress frames included.                                                                        |
| `indexer_last_change_timestamp_seconds`     | Indexer | Chain time of the newest change read since the process started.                                                                  |
| `indexer_node_tip_timestamp_seconds`        | Indexer | Chain time of the node's newest checkpoint, as last read before following.                                                       |
| `indexer_connects_total`                    | Indexer | Attempts that reached a node that is not behind.                                                                                 |
| `indexer_stops_total`                       | Indexer | Stops, by `reason`.                                                                                                              |
| `alias_changes_stored_total`                | Indexer | Alias sets written to the mirror, of any address.                                                                                |
| `alias_changes_applied_total`               | Indexer | Those of accounts.                                                                                                               |
| `alias_stale_refreshes_total`               | API     | Stale accounts met by requests, by `outcome`: `skipped` the chain read, or read the chain because the network was `not_covered`. |
| `alias_reads_total`                         | API     | Alias sets read from a node, by `status`.                                                                                        |
| `alias_read_last_success_timestamp_seconds` | API     | Time of the newest successful alias read.                                                                                        |
| `alias_state_unavailable_total`             | API     | Requests refused because the alias state could not be checked.                                                                   |

### Limits

Whether the node is behind is checked before it is followed only. A node that falls behind while it is followed keeps sending frames, so the covered time keeps moving while changes arrive late.

## Networks that reset

The API mirrors each account's on-chain alias set per network (see "Alias mirror and refresh" in `design/account-rotation.md`). Devnet and localnet start over from genesis, and afterwards the alias object is missing or back at a lower version, so the guard against stale reads keeps the old mirror. The indexer drops its own state when its token turns out to be from another chain, but not the mirror. This is a development-only limitation. After a reset, stop every API instance and the indexer, run:

```sql
BEGIN;
DELETE FROM account_aliases WHERE network = '<network>';
DELETE FROM account_alias_state WHERE network = '<network>';
DELETE FROM indexer_state WHERE network = '<network>';
COMMIT;
```

and start them again. Stop first: a refresh in flight can read the old chain and write after the cleanup. The indexer's state is cleared too, because until the indexer reconnects the API would take the empty mirror as current. Mainnet and testnet never reset.

## Testing proposals (requires localnet network running)

To run localnet test with sui, it's required that Sui runs in the background (localnet).

To accomplish that, you can run:

```
sui client switch --env localnet
sh ../e2e/start-localnet.sh 9000 9123
```

Run it from `api/`. The script keeps two epochs of history, where plain `sui start --force-regenesis` prunes transactions after about an hour; see `test/README.md`.
