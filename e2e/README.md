# UI end-to-end tests

Playwright tests that drive the real app in a browser, against the real API, a
Postgres database and a local Sui network. Signatures are real: the API
verifies them and the chain executes the transactions.

## Running

You need the `sui` CLI, 1.74.1 or later (`suiup install sui@mainnet`, then
`sui client -y envs` once to create its config), and a Postgres server. Then,
from the repo root:

```sh
bun install
cd e2e
bunx playwright install chromium   # once
# or set E2E_BROWSER_CHANNEL=chrome to run on your installed Chrome, no download needed
bun run test                       # or: bun run test:ui / bun run test:headed
```

Playwright starts everything it needs and stops it afterwards:

| Server    | Command                                          | URL                     |
| --------- | ------------------------------------------------ | ----------------------- |
| Local Sui | `start-localnet.sh` (`sui start`, keeps history) | `http://127.0.0.1:9000` |
| API       | builds the SDK, prepares the DB, starts the API  | `http://localhost:3100` |
| App       | Vite dev server (CI: production build)           | `http://localhost:4173` |

Anything already listening on those URLs is reused locally. The ports don't
clash with `bun dev`. Don't reuse a plain `sui start`: an hour after it starts,
its fullnode prunes aggressively, so transactions stop being readable seconds
after they land. Global setup refuses one that is already pruning, but not one
that starts pruning mid-run. Stop it, or keep one from
`./start-localnet.sh 9000 9123` running. The script wipes its data directory
on startup, so give a second network (say, one for manual testing) its own:
`LOCALNET_DIR=/tmp/my-localnet ./start-localnet.sh 9200 9223`.

Configuration (all optional):

| Variable              | Default                                 |
| --------------------- | --------------------------------------- |
| `E2E_DATABASE_URL`    | `postgresql://localhost:5432/sagat_e2e` |
| `E2E_APP_SERVER`      | `dev`, or `preview` when `CI` is set    |
| `E2E_API_PORT`        | `3100`                                  |
| `E2E_APP_PORT`        | `4173`                                  |
| `E2E_SUI_RPC_URL`     | `http://127.0.0.1:9000`                 |
| `E2E_SUI_FAUCET_URL`  | `http://127.0.0.1:9123`                 |
| `E2E_BROWSER_CHANNEL` | Playwright's Chromium                   |

`E2E_SUI_RPC_URL` reaches the API, the app (as `VITE_LOCALNET_RPC_URL`), the
test wallet and the test helpers, so they all use the same network.

`E2E_APP_SERVER=preview` builds the app and serves the production build;
`prebuilt` serves the build already in `app/dist`, which CI uses. Make that one
with `bun run build:app` in `e2e/` (not the root script of the same name), under
the same `E2E_*` variables: the API and RPC URLs are part of the build.

The database is created and migrated on start. Tests never clean it up, and
don't need to (see below). Drop it whenever you like to start fresh.

With the Postgres from `docker-compose.yml`:
`E2E_DATABASE_URL=postgresql://sagat:sagat_dev_password@localhost:5432/sagat_e2e bun run test`.

Failed tests keep a Playwright trace (every step with DOM snapshots, network
and console) and screenshots. `bun run report` opens the HTML report; CI
uploads one per shard, as the `playwright-report-1` and `playwright-report-2`
artifacts.

## How it works

**The wallet.** `wallet/inject.ts` is bundled by `global-setup.ts` and injected
into every page before the app loads. It is
[`@mysten-incubation/dev-wallet`](https://ts-sdks-incubation.vercel.app/dev-wallet/guides/e2e-testing)
holding keys the test controls, with every request auto-approved unless a test
opts out: `createActor(name, { declineSign: true })` rejects every
personal-message signature (sign-in included) from the start, and
`window.__e2eWallet.declineConnect` / `.declineSign` can be flipped at runtime
from `page.evaluate`; `rejectSigning` has it decline every transaction to sign,
the way a user declines rather than a wallet failing; `failRestore` has its
silent session restore throw; `zkLogin` presents the actor's account with a
zkLogin key; `window.__e2eWallet.setOffNetwork(true)` drops the app's network
from the accounts' chains while the wallet still advertises it, as when the user
switches the wallet to another network; and `window.__e2eWallet.signRequests`
counts the signatures asked for, while `.holdSigning()` / `.releaseSigning()`
keep a transaction's signature open. It registers through the wallet-standard window
events, the same way extension wallets do, so the app runs unmodified and no
test code ships in it. One difference from the stock wallet: `E2EWallet`
executes a signed transaction itself and returns the chain's effects, so a
transaction that fails on chain comes back as a failure the way real wallets
report it, where the stock wallet would throw.

**People.** Each test creates its own users with fresh keys:

- `createActor('alice')` gives Alice a browser context (own cookies, own
  wallet) and a page. Every person in a multi-party flow needs their own: the
  API accepts invitations automatically for every key signed in within the same
  browser.
- `createIdentity('bob')` is a user without a browser, for people who only act
  through the API.

Both have `.api` (the SDK client, authenticated as that user once signed in)
and `signMessage` / `signTransaction` with the same key the wallet uses. The
helpers in `support/scenarios.ts` (`setupMultisig`, `proposeTransfer`,
`signProposal`) use them to set up state fast; drive the flow under test
through the UI.

**A second coin.** Global setup publishes `move/test_coin`, a 6-decimal TEST
coin anyone can mint from a shared faucet. `mintTestCoin(chain, address,
amounts)` in `support/test-coin.ts` sends it, for flows that need a coin other
than SUI. For other decimals, symbols or names, `publishTestCoin(chain,
{ decimals, symbol, name })` publishes a coin of its own in a few seconds, and
`mintCoin(chain, coin, address, amounts)` sends it.

Fresh keys mean fresh multisig addresses, so tests never share state and run in
parallel against one database and chain.

**Isolation from the internet.** Only `localhost` and `127.0.0.1` are
reachable. Outside services (Slush, WalletConnect, public RPCs) are blocked, and
the mainnet coin list is answered with an empty list.

## Writing tests

- Select elements with `data-testid`, not text or labels. Add a test ID to the
  component when one is missing. For state, prefer data attributes such as
  `data-status` on proposal rows and pages over reading badge text.
- Assert outcomes beyond the UI when it matters, e.g. `chain.balance(address)`
  after executing a transfer.
- Another user's page only updates when a poll fires (every 10 to 60
  seconds): reload it or use the refresh button instead of waiting. To test
  a poll itself, call `actor.installFakeClock()` before signing in and
  fast-forward `page.clock`.
- A multisig can only have one pending proposal paying gas from the same coin at
  a time; the API rejects the second one.

## Docs screenshots

`docs-screenshots/walkthrough.spec.ts` walks one person through a first use of
the app and writes the getting-started screenshots, then those of the wallets
and tools pages and the external proposers card, to
`docs/public/screenshots/`, each in light and as a `-dark` twin. Same
prerequisites as the tests (`sui` CLI, Postgres, `bunx playwright install
chromium` once). From the repo root:

```sh
bun run docs:screenshots
```

It runs on a stack of its own and never reuses a running server: a fresh local
network on `9300`/`9323` with day-long epochs (data in `.cache/localnet-docs`),
the API on `3199` with the database `sagat_docs_screenshots` dropped and
recreated, and the app on `4199`. The same `E2E_*` variables override the ports
and URLs. Because every run drops the database and deletes the chain directory,
`E2E_DATABASE_URL` and `LOCALNET_DIR` are ignored; set
`DOCS_SCREENSHOTS_DATABASE_URL` and `DOCS_SCREENSHOTS_LOCALNET_DIR` instead.
The app shows Mainnet: the API serves `mainnet` from the local network, and the
browser's calls to the mainnet fullnode are answered by it too.

People have fixed keys, the same as the app's dev wallet
(`sha256("sagat-demo:<name>")`, plus `you` and `alex-backup` for the reader;
the external proposers scenario has people of its own), so addresses stay the
same from run to run; digests, object IDs and dates change.

To add a shot, add a step to the spec and call `shoot(page, '<name>')` once the
content it shows is visible. File names are lowercase kebab-case; every shot
is at 2x, in light with a `-dark` twin, with toasts hidden: 1500x800 for the
walkthrough, and 1600 wide for the wallets, tools and external proposers shots
so full addresses fit on one line, 900 high except the Transaction Signer shot,
which is taller to show the whole tool.
