# Pods Connect

_Design. Drafted 2026-12-02 with the first implementation (DBU-1318)._

## Goal

An app connects to a pod the way it connects to a wallet. Anything the app asks to execute becomes a proposal that the pod's signers approve in Pods, and the app gets the result once the proposal executes.

Two parts:

- **This repo:** the window apps open (`/connect`), app sessions, and the origin on proposals.
- **`ts-sdks`:** `@mysten/pods-wallet`, a wallet standard adapter that dApp Kit lists by default.

Not here: the address-balance gas fix (coin reservations in the gas payment), which ships separately.

## The design in short

- The app opens a Pods window. A signer of a pod, signed in there, picks the pod. The app gets an **app session**: a token that names the app's origin and the pod.
- When the app asks to execute a transaction, it opens the window again. A signer reviews the transaction, as on Review of a new proposal, and **proposes and signs it with their own wallet**. The proposal carries the app's origin.
- The window answers the app as soon as the proposal exists. The app then **follows the proposal** with its app session, from its own origin, until it is executed or cancelled, and reads the signature and effects from the API.
- An app session **signs nothing and proposes nothing**. It only labels a proposal a signer makes, and reads the proposals that carry its origin.

## Wire protocol

The transport is `@mysten/window-wallet-core`, as Slush uses it, unchanged: the app opens `<pods app>/connect#<request>`, and the window answers with `postMessage` to the app's origin.

| Request                        | Answer                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `connect`                      | `{ session }`: the app session                                                                            |
| `sign-and-execute-transaction` | `{ bytes, digest, signature: '', effects: '' }` once the proposal exists; the empty fields mean "not yet" |
| `sign-transaction`             | Rejected: a pod executes through proposals only                                                           |
| `sign-personal-message`        | Rejected: a pod signs no message                                                                          |

The app session is a JWT with the claims a window wallet session has, so the adapter reads it with `decodeJwtSession`: `aud` is the app's origin, and `payload.accounts` holds one account, the pod, with its multisig public key, its name as `label`, `chains` for the networks the API serves, and `features: ['sui:signAndExecuteTransaction']`.

To wait for the result the adapter polls `GET /v1/connect/proposals/{digest}` with the session as a bearer token:

```json
{
	"digest": "…",
	"status": "PENDING | CANCELLED | SUCCESS | FAILURE",
	"transactionBytes": "…",
	"execution": { "signature": "…", "effects": "…" }
}
```

`execution` is null until the proposal is `SUCCESS` or `FAILURE` and the node has the transaction. `CANCELLED` rejects the app's request.

## API

| Route                                      | Who                                                         | What                                                                                       |
| ------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `POST /v1/accounts/{address}/app-sessions` | A signed-in caller whose accepted key signs for the account | Opens an app session for an origin                                                         |
| `POST /v1/proposals`, with `appSession`    | As before: the signature over the transaction decides       | Stores the session's origin as the proposal's `origin`                                     |
| `GET /v1/connect/session`                  | The app, with its session                                   | What the session says. The window checks a session with it before it builds anything       |
| `GET /v1/connect/proposals/{digest}`       | The app, with its session                                   | Where a proposal with the session's origin on the session's account stands, and its result |

- `proposals.origin` is a new nullable column (migration 0014). `GET /v1/proposals*` return it as `origin`; the legacy routes do not.
- The session is signed with the API's JWT secret under the subject `app`. The sign-in cookie (`cookie`) and script tokens (`script`) are other subjects, so none of the three passes for another.
- An origin is `https`, or `http` on localhost, written as `URL.origin` writes it.
- `/v1/connect/*` answers any origin, without credentials (`Access-Control-Allow-Origin: *`, no cookie). Every other route keeps the allow-list.
- Following a proposal also settles it: when its signatures reach a threshold and the chain has the transaction, the outcome is recorded, as verify does. Whoever executed it may never have told the API.
- Any other proposal is not found for the app: the pod's own proposals, another app's, and the same app's on another pod.

## The window

`/connect` is a full route: it needs a connected wallet and a sign-in, like any pod page. It renders without the sidebar, with the network and the wallet in a header.

- The window answers through `window.opener`, so the app must never be served with `Cross-Origin-Opener-Policy: same-origin`, which would cut it off from the app that opened it. It is not today.
- The request is taken out of the URL before error reporting starts, since it can hold the app session, and kept in the tab's session storage so a reload does not lose it.
- The title names the app by its **origin**. The request gives it, and the window answers only to it, so an app that names another origin gets no answer: no session, and no proposal's digest. The name the app gives is shown as the app's word.
- **Connect** lists the viewer's pods on the selected network. A pod that fails a signers check is listed and cannot be picked.
- **Propose** first checks the session with the API (it is the requesting origin's, for this pod and network), the network, and that the viewer signs for the pod there. It then sets the pod as the sender, builds the transaction against the app's own node, and runs the checks a pasted transaction gets. Review is the new-proposal Review: title, expiry, simulation, the alias-call warning, then Propose and sign, with the same refusals before the wallet opens.
- After proposing, the window becomes the proposal's page, where the viewer can share the link or execute. The proposal page shows "Requested by `<origin>`".

## What an app can and cannot do

- It learns the pod's address, name and multisig public key, which holds the signers' public keys.
- It cannot create a proposal: only a signer's signature over the transaction does, and the API checks it as before.
- It can read the status, bytes and result of the proposals that carry its origin. Nothing else of the pod.
- The origin on a proposal is the API's word, and the session behind it is one a signer opened for that origin. Whoever holds an origin's session can ask in its name, so the origin says whose session asked, not what the transaction does. Signers check the transaction.

## Decisions to confirm

- **Sessions last 30 days and cannot be revoked.** They are stateless tokens. Given what a session allows, this seemed enough to start; a table of sessions with a revoke action is the next step if not.
- **One pod per session.** Connecting again replaces it.
- **The answer comes before execution.** The window does not stay open until the threshold is met, which can take days. The adapter waits instead. Its wait does not survive a reload of the app: the proposal goes on, and the API still answers for its digest, but the adapter has no call to pick a wait up again yet.
- **A session covers every network the API serves.** The proposer is checked on the proposal's network when they propose.
- **The window stays open as the proposal's page.** The app that opened a window can navigate it later, as it can any wallet's window, and here the viewer may go on to execute in it. Closing it and leaving the proposal to the app's own tab list is the alternative.
- **Following a ready proposal reads the chain.** While a proposal has its signatures and is not executed, each poll of a waiting app is one node read. The adapter backs off to one poll per 15 seconds.
- **The window's copy and layout are provisional.** It was built without design frames: the design file was not at hand, so whether frames for it exist is not known. It uses the existing tokens and components only, in light and dark.

## Known gaps

- **A proposal that expires, or can never run, stays `PENDING`.** The API has no status for it (see the TODO in `lookupAndVerifyProposal`), so an app waiting on such a proposal waits until it aborts or the user disconnects. Cancelling the proposal in Pods ends the wait.
- **Pods must opt out of its own wallet.** Once the app moves to a dApp Kit that lists Sui Pods by default, its wallet picker would offer Sui Pods, which cannot sign the sign-in message. Pass `podsWalletConfig: null` to `createDAppKit` in that upgrade.
- **No guide page yet.** The user guide gets its page when the adapter is published and apps can list Sui Pods.

## Tests

- `api/test/v1-connect.test.ts`: sessions, their separation from the other tokens, CORS, the origin on proposals, following a proposal to its result.
- `api/test/migrations`: 0014 keeps every proposal and leaves `origin` null.
- `app/test/connect.test.ts`: reading a request, the session check, the app's transaction.
- `e2e/tests/connect.spec.ts`: an app on another origin connects, asks for a transfer, and reads the result after the pod executes it; cancel, reject, a refused session, an unsupported request.
