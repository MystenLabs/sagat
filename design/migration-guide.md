# Migrating an API integration to the v1 API

_Draft, 2026-09-28, revised 2026-10-14. Written ahead of the release from the design in [account-rotation.md](account-rotation.md). Names marked **proposed** are final only once the release ships; this guide is updated in the same pull request as the code._

_Direction revised 2026-11-17: `/v1` is built per feature and covers the account-scoped routes only, in one SDK package beside the existing client, with every signer set in an account's alias set that the API can identify acting on that network, and signed message texts unchanged. Every section below except "Who needs this" predates that: routes, fields, SDK, signed messages, executing a proposal, exports and new routes for rotation. Each is corrected in the pull request that adds its route; until then [account-rotation.md](account-rotation.md) is the reference. The account routes (`/v1/accounts`, `/v1/invitations`) and the proposal routes (`/v1/proposals`) are corrected, and signer changes have their own section, which replaces the proposed new routes for rotation._

## Who needs this

Anyone calling the Sagat API directly or through the SDK from the repository: scripts, CI jobs, the Rust client.

The web app needs nothing from you. It updates with the release.

**Nothing breaks on release day, apart from the stricter input, the new cancel message and the 503 when a node cannot be read, listed below.** The routes you use today keep working, frozen, on top of the new schema. The new API lives under `/v1`. The session cookie and script token are shared, so you can move one call at a time.

Five things to plan for:

- **Legacy routes refuse an account whose signers changed.** They answer HTTP 409 with `{"error":"An account whose signers changed is served by the /v1 routes only."}`. An account counts as changed when its alias set on any supported network is anything other than exactly its own address: after a signer change, or an alias added by hand. Calling `enable` alone does not count. The 409 comes from `GET /multisig/:address`, `GET /proposals`, `GET /proposals/digest/:digest`, `POST /proposals`, `POST /proposals/:id/vote`, `POST /proposals/:id/cancel`, `POST /multisig/:address/add-proposer` and `POST /multisig/:address/remove-proposer`, to any caller, before the membership check. The connection and invitation listings (`GET /addresses/connections`, `GET /addresses/invitations/:publicKey`) leave a changed account out silently rather than failing. An account with an ML-DSA-65 key in its original signer set is refused and left out the same way, with `{"error":"An account with an ML-DSA-65 signer is served by the /v1 routes only."}`. An account that went back to its original set after an ML-DSA-65 set acted is served again, and its proposals can carry ML-DSA-65 keys and signatures in `signatures`. An account missing from a listing is not deleted and your membership is not lost; it is only visible under `/v1`. `verify`, `verify-by-digest`, `POST /multisig`, accept, reject, sign-in, `POST /addresses` and `GET /addresses/:address` stay open, so a proposal that changed the account's signers can be verified. Read and write a changed account through the `/v1` routes in "Routes" below. If your team never changes signers and has no ML-DSA-65 signer, you never see this 409.
- **Legacy routes read the alias set again.** The routes above that refuse a changed account, and the two listings, first read the account's alias set from the chain again when the last read is older than a minute, on every supported network. When a node cannot be read, create, vote, cancel, `add-proposer` and `remove-proposer` answer a 503 that names the account and network, also for an account whose signers never changed: `The signers of account <address> on <network> could not be checked. Please try again.` The reads and the two listings answer from the last read.
- **Legacy routes are removed once their traffic reaches zero.** There is no fixed date. Migrating early keeps you off the last-user list.
- **Stricter input on some legacy routes.** `add-proposer` and `remove-proposer` accept `expiry` only in the form `YYYY-MM-DDTHH:MM:SS`, with an optional fraction of up to nine digits, followed by `Z` or a `±HH:MM` offset, such as `2026-11-05T13:48:41.000Z`. Create, vote, cancel, accept, reject, `add-proposer` and `remove-proposer` accept a signature only as canonical base64. Other forms get a 400. `POST /proposals` refuses with a 400 a transaction whose expiration names another chain than the network's, and one that uses no owned objects and names no chain in its expiration.
- **Cancel takes only the new message.** `POST /proposals/:id/cancel` accepts only the signed text `Cancelling proposal <digest> on multisig <address>`. The old `Cancel proposal <id>` gets a 400. See "Signed messages" below.

## What changed, in one paragraph

A "multisig" used to be both the address that owns assets and the list of keys that sign for it. These are now two things. The **account** is the address that owns assets and sends transactions. A **signer set** is a list of keys, weights, and a threshold. An account can have several signer sets, and they can differ per network.

If you never rotate signers, your account has one signer set with the same address as the account, and your integration does the same work as before under new names.

## Five-minute migration for the common case

The common case is a script that authenticates, creates proposals, and perhaps signs or reads them.

1. Install the new SDK package. It talks to `/v1` only.
2. Replace `multisigAddress` with `accountAddress` wherever you send or read it.
3. Rename the SDK calls using the table below.
4. If you combine signatures and execute yourself, read "Executing a proposal".
5. Run your script against testnet.

If you call the API directly without the SDK, prefix every path with `/v1` and apply the route table.

Authentication does not change. The connect message, the script token, and its one hour lifetime are the same.

## Routes

| Before                                                                   | After                                    | Notes                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------ | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /multisig`                                                         | `POST /v1/signer-sets`                   | **Proposed.** Creates a composition. Also creates the account with the same address.                                                                                                                                                                |
| `GET /multisig/:address`                                                 | `GET /v1/accounts/:address`              | The account on the network, see "Accounts" below. Open to any key of an acting signer set, whatever its answer.                                                                                                                                     |
|                                                                          | `GET /v1/signer-sets/:address`           | **Proposed.** Returns one composition with its members.                                                                                                                                                                                             |
| `POST /multisig/:address/accept`                                         | `POST /v1/accounts/:address/accept`      | A key's answer to the account, for any key of an acting signer set. Body `signature` and `expiry`, signed with the new accept message. The address must be canonical.                                                                               |
| `POST /multisig/:address/reject`                                         | `POST /v1/accounts/:address/reject`      | As accept, with the new reject message. Rejecting again answers as the first time and records nothing.                                                                                                                                              |
| `POST /multisig/:address/add-proposer`                                   | `POST /v1/accounts/:address/proposers`   | Body `proposer`, `signature` and `expiry`, signed with the same message as before.                                                                                                                                                                  |
| `POST /multisig/:address/remove-proposer`                                | `DELETE /v1/accounts/:address/proposers` | Same body and message as before. Cancels the proposer's pending proposals on the network, never a signer change. Answers `{ removed, cancelledProposals }`: whether this call removed the proposer, and the digests of the proposals it cancelled.  |
| `GET /addresses/connections`                                             | `GET /v1/accounts`                       | Accounts a key of the session has accepted on the network, each once, and the ones a key was removed from.                                                                                                                                          |
| `GET /addresses/invitations/:publicKey`                                  | `GET /v1/invitations`                    | Accounts where a key of the session is in an acting signer set and has not answered. `showRejected=true` lists the rejected ones instead.                                                                                                           |
| `POST /proposals`                                                        | `POST /v1/proposals?network=`            | Body `accountAddress`, `transactionBytes`, `signature`, an optional `description` and, for a signer change, optional `labels`. The address must be canonical; one that is no account gets the 403 a non-signer gets. Answers 201 with the proposal. |
| `GET /proposals`                                                         | `GET /v1/proposals`                      | Query `accountAddress`, `network`, and optional `status`, `nextCursor` and `perPage`. Needs a session.                                                                                                                                              |
| `POST /proposals/:id/vote`                                               | `POST /v1/proposals/:digest/vote`        | Addressed by digest. Body `signature`. Answers with the proposal. A signer change takes signatures from keys of the set it replaces and of the set it adds.                                                                                         |
| `POST /proposals/:id/cancel`                                             | `POST /v1/proposals/:digest/cancel`      | Addressed by digest. Body `signature`, signed with the same message as before. Answers with the proposal. A signer change only by an accepted signer who stays.                                                                                     |
| `POST /proposals/:id/verify`, `POST /proposals/:digest/verify-by-digest` | `POST /v1/proposals/:digest/verify`      | Addressed by digest, no body, open to anyone. Records `executedVia`. Also looks up a cancelled proposal that calls `0x2::address_alias`. Answers with the proposal.                                                                                 |
| `GET /proposals/digest/:digest`                                          | `GET /v1/proposals/:digest`              | Public. Response changed, see below.                                                                                                                                                                                                                |
| `POST /addresses`, `GET /addresses/:address`                             | `/v1/addresses`, same shape              | **Proposed.**                                                                                                                                                                                                                                       |
| `/auth/*`                                                                | unchanged, shared by both route sets     |                                                                                                                                                                                                                                                     |

Every `/v1` account route takes a required `network` query parameter, such as `?network=mainnet`, and answers for that network only. Each one first reads the account's alias set from the chain again when the last read is older than a minute. When the chain cannot be read, the reads answer from the last read with `signerSetsStale: true`, and accept, reject and the proposer routes are refused with a 503.

The proposal routes follow the same rule for the proposal's account and network. Create, vote and cancel are refused with a 503 when the alias set cannot be read; the list and `GET /v1/proposals/:digest` answer from the last read with `signerSetsStale: true`. The routes addressed by digest take no `network`: the proposal names it. Verify does not check the threshold first. It also looks up a cancelled proposal that calls `0x2::address_alias`: when the chain has it, the proposal takes its on-chain outcome in place of cancelled, with `executedVia`, and otherwise it stays cancelled. After it records a proposal that calls `0x2::address_alias` and succeeded, it reads the account's alias set again. Create refuses the same transactions as the legacy route (see "Stricter input" above). A transaction that calls `0x2::address_alias` is refused with a 400 while another proposal of the account and network that calls it is pending: one at a time per account and network. A pending one whose expiration epoch has passed no longer counts. Who may call each route is the access table in [account-rotation.md](account-rotation.md#signer-resolver).

A `/v1` route’s own errors answer `{ "error": "…" }` as JSON, also a request with no session (401, `Unauthorized`) and a body over the size limit (413, `Payload Too Large`). Three answers come as plain text from the shared middleware: a body that is not valid JSON (400, `Malformed JSON in request body`), a method and path that match no `/v1` route, a wrong method on an existing path included, as there is no 405 (404, `404 Not Found`), and the origin check (403, `Forbidden`), which refuses only a request from an origin that is not allowed when it is not a GET and has a form-like or missing content type. A key in no acting signer set of the account on the network, and an address that is no account, get a 403 with “You are not a signer of this account on this network.” A signer who has not accepted the account, on a route that needs an accepted signer, gets a 403 with “You have not accepted this account.”

Signer changes are described at the end. You do not need them unless you rotate signers.

## Fields

| Where                | Before                                                              | After                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create proposal body | `multisigAddress`                                                   | `accountAddress`. `network` moves to the query.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Proposal             | `multisigAddress`                                                   | `accountAddress`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Proposal             | `multisig.name`                                                     | `accountName`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Proposal             | `multisig`                                                          | `signerSets`: the signer sets that act for the account on the proposal's network, one for an account that never changed and none or several once its alias set changes, then the original set when it no longer acts there, each with `address`, `threshold`, `members`, `currentWeight`, `acting` and `original`. For a signer change, only the set it replaces: while pending, only while that set acts; once no longer pending, as the change describes it; then the original set when it is not that set. |
| Proposal             | `currentWeight`                                                     | Moved into each element of `signerSets`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Proposal             | `totalWeight`                                                       | Removed, see the note below the table.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Proposal             | `id`                                                                | Removed. A proposal is addressed by `digest`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Proposal             | `status`                                                            | A name: `PENDING`, `CANCELLED`, `SUCCESS`, `FAILURE` or `EXPIRED`, as the list's `status` filter takes.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Proposal             |                                                                     | `ready`: true when an acting set in `signerSets` has reached its threshold. For a signer change, the set it replaces must reach its threshold, and the new set's signers must have signed for theirs.                                                                                                                                                                                                                                                                                                         |
| Proposal             | `events`                                                            | `created` and `proposer`, each an audit log event or null, as on the legacy route, and `cancelled`: the proposal’s newest `proposal.cancelled` event, or null. Not on list items.                                                                                                                                                                                                                                                                                                                             |
| Proposal             | `signatures`                                                        | Each `{ signature, signedAt }`, without `proposalId` and `publicKey`: the key is inside the serialized signature. Not on list items, which carry `signedBy`, the addresses of the keys that signed. `signedAt` is when the signature was added, null for ones recorded before times were kept.                                                                                                                                                                                                                |
| Proposal             |                                                                     | `executedVia`: the address that signed for the account at execution, as it is, recorded when the proposal is verified. Null until then, or when it could not be read.                                                                                                                                                                                                                                                                                                                                         |
| Proposal             |                                                                     | `kind`: `transaction`, `alias_call` for a transaction that calls `0x2::address_alias`, or `signer_change`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| Proposal             |                                                                     | `signerChange`: `{ removes, adds, labels }`, what the API reads of a signer change in the bytes, or null when `kind` is not `signer_change`, see "Signer changes".                                                                                                                                                                                                                                                                                                                                            |
| Proposal             |                                                                     | `signerSetsStale`: true when the alias set could not be read from the chain, so `signerSets` are as last read.                                                                                                                                                                                                                                                                                                                                                                                                |
| Proposal list        | `data`                                                              | `proposals`, beside `network`, `accountAddress`, `hasNextPage`, `nextCursor`, `perPage` and `publicKeys`.                                                                                                                                                                                                                                                                                                                                                                                                     |
| Vote response        | `hasReachedThreshold`, `currentWeight`                              | The proposal. Read `ready` on it, and `signerSets[].currentWeight` for one tally per set.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Connections          | an object of multisigs per public key                               | `accounts`: each account once, sorted by address, and `removed`, beside `network` and `publicKeys`.                                                                                                                                                                                                                                                                                                                                                                                                           |
| Invitations          | an array of multisigs                                               | `invitations`: each account once, beside `network` and `publicKeys`.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Account              | `isVerified`, `threshold`, `members`, `totalMembers`, `totalWeight` | `signerSets` and `signerSetsStale`, see "Accounts" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Account              | `draftedBy`                                                         | `createdBy`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Member               | `multisigAddress`, `isAccepted`, `isRejected`                       | `answer`: the key's answer to this account, `accepted`, `rejected` or `invited`. Members sit inside their set, so they carry no set address.                                                                                                                                                                                                                                                                                                                                                                  |
| Member               | `publicKey`                                                         | `address`: the address of the key. The key is in `publicKeys`, see below the table.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Member               | `label`                                                             | Unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Proposer             | `address`, `addedBy`, `addedAt`, `event`                            | Unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Keys named by address appear once per response, in `publicKeys` at its top level: an object from each address to its Sui public key in base64. Keys inside a serialized signature, event proofs included, are not added to it. Signer set members, `signerChange.labels`, `signedBy` and `removed` name a key by address; look it up there, and check that the key gives that address. The answers to accept and reject carry their `publicKey` directly.

Every `/v1` proposal route but the list answers with the proposal in one shape, the one `GET /v1/proposals/:digest` returns. List items carry `signedBy` in place of `signatures` and no `events`, with one `publicKeys` for the page. The legacy routes return a shorter proposal from create and the list, and the public one from `GET /proposals/digest/:digest`; cancel and verify return no proposal.

The legacy `totalWeight` on `GET /proposals/digest/:digest` is the multisig's threshold, not the sum of member weights; the name was misleading. To check progress, compare `signerSets[].currentWeight` with `signerSets[].threshold`, or use `ready`.

Shape of `signerSets` on a proposal:

```json
{
	"ready": false,
	"signerSets": [
		{
			"address": "0x...",
			"threshold": 2,
			"currentWeight": 1,
			"members": [
				{
					"address": "0x...",
					"weight": 1,
					"order": 0
				}
			],
			"acting": true,
			"original": true
		}
	]
}
```

- The sets that act on the proposal's network come first, each with `acting: true`. `original` is true on the one at the account's address. It is a convenience: the address is what identifies the original set.
- Once the original set no longer acts there, or is not the set a signer change replaces, it comes last with `acting: false`, `original: true` and `currentWeight: 0`. It counts no signatures and changes nothing that is counted: `ready`, the status, or which keys may vote, cancel or create. It is listed so a client without the account can rebuild the account's address from it.

Members here carry no `label`. Key labels (0010) appear on a proposal only as `signerChange.labels`, for the keys a signer change adds, on every `/v1` proposal response, `GET /v1/proposals/:digest` included, and only when the session's key is in a set that acts for the account on the proposal's network.

## Accounts

`GET /v1/accounts`, `GET /v1/invitations` and `GET /v1/accounts/:address` return accounts in this shape, for the network in the query:

```json
{
	"address": "0x...",
	"name": "Treasury",
	"createdBy": "0x...",
	"createdAt": "2026-11-20T10:00:00.000Z",
	"signerSets": [
		{
			"kind": "signer_set",
			"address": "0x...",
			"threshold": 2,
			"members": [
				{
					"address": "0x...",
					"weight": 1,
					"order": 0,
					"answer": "accepted",
					"label": "Alice's Ledger"
				}
			],
			"acting": true,
			"original": true
		}
	],
	"signerSetsStale": false
}
```

- `signerSets` has one entry per signer set. The first is the original set, the one at the account's address, which the address is derived from. It is always returned, also on a network where it no longer acts. After it come the other addresses in the alias set on the network. For an account that never changed there is one entry.
- An entry is a composition the API holds (`kind: "signer_set"`) or an address the API cannot identify (`kind: "unknown"`), which carries only `address` and can sign for the account.
- `acting` is true when the set is in the alias set on the network, so it is false only for the original set once it was removed there.
- `original` is true for that first entry and false for the others. It is a convenience: the address is what identifies the original set.
- Each member carries `address`, the address of its key, `answer`, the key's answer to this account, and `label`, the account's name for the key or null. The key itself is in the response's `publicKeys`.
- `signerSetsStale` is true when the alias set could not be read from the chain, so the signer sets are as last read. It is false otherwise.

`GET /v1/accounts/:address` adds `network`, `signerChangesEnabled`, `networksWithDifferentSigners`, `proposers`, `openSignerChange` and `publicKeys`. `openSignerChange` is the newest pending signer change that has not expired, `{ digest }`, or null.

`GET /v1/accounts` also returns `removed`: the accounts one of your keys was removed from on the network, each with the `memberAddress` of that key, the `signerSetAddress` that was removed, the `eventId` of its `alias.removed` row, `removedAt` and `transactionDigest`. `transactionDigest` is null unless the last change to the alias object is a signer change the API holds whose note removes that set.

## SDK

| Before                                                                                                                 | After                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `createMultisig`                                                                                                       | `createSignerSet` (proposed)                                                                    |
| `getMultisig`                                                                                                          | `getAccount(address, network)`, `getSignerSet` (proposed)                                       |
| `acceptMultisigInvite`                                                                                                 | `acceptAccountInvite(address, { network, signature, expiry })`                                  |
| `rejectMultisigInvite`                                                                                                 | `rejectAccountInvite(address, { network, signature, expiry })`                                  |
| `getMultisigConnections`                                                                                               | `getAccounts(network)`                                                                          |
| `addMultisigProposer`                                                                                                  | `addAccountProposer(address, { network, proposer, signature, expiry })`                         |
| `removeMultisigProposer`                                                                                               | `removeAccountProposer(address, { network, proposer, signature, expiry })`                      |
| `getInvitations(publicKey, { showRejected })`                                                                          | `getInvitations(network, { showRejected })`, for every key of the session                       |
| `createProposal`                                                                                                       | `createProposal({ network, accountAddress, transactionBytes, signature, description, labels })` |
| `getProposals`                                                                                                         | `getProposals({ accountAddress, network, status, nextCursor, perPage })`                        |
| `getProposalByDigest`                                                                                                  | unchanged name, renamed fields                                                                  |
| `voteForProposal`                                                                                                      | `voteForProposal(digest, { signature })`                                                        |
| `cancelProposal`                                                                                                       | `cancelProposal(digest, { signature })`                                                         |
| `verifyProposalByDigest`                                                                                               | unchanged name: `verifyProposalByDigest(digest)`                                                |
| `verifyProposal(proposalId)`                                                                                           | none; use `verifyProposalByDigest(digest)`                                                      |
| `connect`, `disconnect`, `checkAuth`, `registerPublicKey`, `registerPublicKeys`, `registerAddresses`, `getAddressInfo` | unchanged                                                                                       |

The `/v1` client is `SagatV1Client` from `@mysten/sagat/v1`. It parses every response with the schemas exported beside it, checks each key in `publicKeys` against its address, and fills the keys in: a `publicKey` next to the `address` of each member and label and the `memberAddress` of each `removed` entry, an `address` and `publicKey` on each signature, and `signedBy` as `{ address, publicKey }[]` on list items and single proposals alike. `findAliasCalls`, exported from `@mysten/sagat`, lists the calls to `0x2::address_alias` in a transaction. The builders and checks for signer changes are exported beside it, see "Signer changes".

Types: `MultisigMember` becomes `AccountMember`, `MultisigProposer` becomes `AccountProposer`, and `Account`, `AccountDetails`, `AccountList`, `InvitationList`, `ProposalList`, `ProposalListItem`, `AliasCall`, `ProposalSignerChange` and `NoteEntry` are new.

The package name may change before the first publish. If it does, this guide will say so here.

## Signed messages

Under `/v1`, accept and reject take two new messages that name the account and carry an expiry: `PersonalMessages.acceptAccountInvitation` and `PersonalMessages.rejectAccountInvitation`. The `expiry` takes the same form as on the proposer routes. Every other text is unchanged, so the proposer routes under `/v1` take the same messages as the legacy ones. Legacy routes keep verifying the old text, except cancel, which already takes only the new text. If you build these strings yourself instead of using `PersonalMessages` from the SDK, update a cancel string now, and the accept and reject strings when you move those calls.

| Purpose           | Before                                                                 | Under `/v1`                                                        |
| ----------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Connect           | `Verifying address ownership until: <expiry>`                          | unchanged                                                          |
| Accept invitation | `Participating in multisig <address>`                                  | `Accepting invitation to account <address>. Valid until: <expiry>` |
| Reject invitation | `Rejecting multisig invitation <address>`                              | `Rejecting invitation to account <address>. Valid until: <expiry>` |
| Add proposer      | `Adding proposer <p> to multisig <address>. Valid until: <expiry>`     | unchanged                                                          |
| Remove proposer   | `Removing proposer <p> from multisig <address>. Valid until: <expiry>` | unchanged                                                          |
| Cancel proposal   | `Cancel proposal <id>`                                                 | `Cancelling proposal <digest> on multisig <address>`               |

## Executing a proposal

Execution still happens in the client. What changed is which keys you combine.

Before, you rebuilt the combined key from `proposal.multisig.members` and combined every signature.

After:

1. Once `proposal.ready` is true, pick a signer set from `proposal.signerSets` whose `currentWeight` is at least its `threshold`.
2. Rebuild the combined key from that set's `members`, in `order`.
3. Combine only the signatures whose public key is in that set, in the same order.
4. Execute, then call `POST /v1/proposals/:digest/verify`. The proposal it returns names the set you used in `executedVia`.

Here `proposal` comes from `getProposalByDigest` of `SagatV1Client`, which fills in each `publicKey`. If you call the API directly, look up each member's key in `publicKeys` by its `address`, and read each signature's key from the signature: `parseSerializedSignature` gives its raw bytes and scheme, so build the key with `publicKeyFromRawBytes` before comparing it with `publicKeys`. List items carry no signatures.

```ts
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { publicKeyFromSuiBytes } from '@mysten/sui/verify';

const set = proposal.signerSets.find(
	(s) => s.currentWeight >= s.threshold,
);
if (!set)
	throw new Error('No signer set has reached threshold');

const members = [...set.members].sort(
	(a, b) => a.order - b.order,
);

const key = MultiSigPublicKey.fromPublicKeys({
	threshold: set.threshold,
	publicKeys: members.map((m) => ({
		publicKey: publicKeyFromSuiBytes(m.publicKey),
		weight: m.weight,
	})),
});

const signatures = members.flatMap(
	(m) =>
		proposal.signatures.find(
			(s) => s.publicKey === m.publicKey,
		)?.signature ?? [],
);

const combined = key.combinePartialSignatures(signatures);
```

Passing a signature from a key outside the chosen set makes the combination fail. This is the most likely mistake when migrating.

For a signer change, `ready` also waits until the new set's signers have signed for their own threshold, so you need not hold execution yourself. You may still check `signerChangeProof` (see "Signer changes") from the bytes and the signatures, as the app does before it offers to execute. Combine only the signatures of the set it replaces, as in step 3.

The transaction sender is the account address. It is not the signer set address, and you do not change it.

## Exports

Exported files carry `type` and `version`. A composition export (`sagat.multisig-composition`) is `version: 2`: `multisig` is still the original set at the account’s address, now with `acting` for the export’s `network`, beside `signerSets`, every set that acts there at its own address, and `otherSignerSets`, the aliases no known set makes up. The three are `null` when the app couldn’t check the alias set. A proposal export (`sagat.proposal`) is `version: 2`: it drops the proposal id, keeps `digest` and `network`, and keeps the old names `multisigAddress` and `multisig`.

## Things that did not change

- Legacy routes. They keep working until their traffic is zero, except for an account whose signers changed or that has an ML-DSA-65 signer, the 503 when a node cannot be read, the stricter input and the new cancel message listed at the top of this guide, and signer changes, which they never serve.
- Authentication, tokens, and cookies. One session works against both route sets.
- Proposal ids and digests. Existing proposals keep both.
- Account addresses. Every existing multisig address is now an account with the same address.
- Signatures already collected on pending proposals.
- Limits on proposers and page sizes.

## Signer changes

A signer change is a proposal that replaces one acting signer set with another on one network, see [account-rotation.md](account-rotation.md#changing-signers). It has no route of its own: it goes through the proposal routes, and the `/v1` routes read the alias set from the chain again before they decide. The alias set, with each entry classified, comes with `GET /v1/accounts/:address` as `signerSets`.

### Building one

`@mysten/sui` 3.x refuses `0x2::address_alias` calls by default, so pass `restrictedMoveCalls: []` to `build`, `toJSON` and `getDigest`, or set it on the client.

1. Enable signer changes once per network: propose a transaction built with `buildEnable(tx)` and execute it like any proposal. `enable` cannot share a transaction with the first change.
2. Build the change with `buildSignerChange(tx, { account, aliases, oldSet, newSet, known, chain, epoch })`, on a transaction whose sender is the account. `aliases` is the account's alias set from a node you pick, `oldSet` the address of the set being replaced, `newSet` the new composition, `known` compositions you know for the aliases, the old set's among them, `chain` the network's chain identifier and `epoch` the current epoch. It throws when the new set is already an alias, since a signer change always adds a set; to remove a set without adding one, propose the `remove` alone, with no note, as a plain alias proposal. It appends `add` and `remove` in the order the alias set allows, then the composition note, and an expiration that names the chain and is valid through the end of the next epoch. A change that expired is proposed again. It stays listed as pending, but no longer counts for one at a time.
3. Propose it with `POST /v1/proposals`, signed by an accepted signer of the old set who stays in the new one. Share it with the new signers: they confirm the change by signing it. `labels` names the new set's keys in the order of its members in the note's `signer_set` input, not the order of the `signer_key` inputs. Only keys new to the account are labelled.

### The composition note

The note is a list of pure string inputs that no command uses, each a line of JSON with its fields in a fixed order and `version: 2`. `compositionNote` writes them: the change first, then one `signer_key` input per key of the removed and the added set, then one input per address in `before` and `after` together, each in address order. One of each type:

```text
{"type":"signer_change","version":2,"account":"0x...","before":["0x...","0x..."],"after":["0x...","0x..."]}
{"type":"signer_key","version":2,"address":"0x...","publicKey":"..."}
{"type":"signer_set","version":2,"address":"0x...","threshold":2,"members":[{"address":"0x...","weight":1},{"address":"0x...","weight":1}]}
{"type":"other_signer_set","version":2,"address":"0x..."}
```

A `signer_key` is a key with its own address. A `signer_set` is the removed or the added set, with its members by address in order, and each member has a `signer_key`. An `other_signer_set` is any other alias, a registered key's own address included, even one whose composition you know. Addresses are normalised, lists are sorted, and public keys are Sui public keys in base64. Keys have inputs of their own because an input is capped at 16 KiB, and a set of large keys, such as ten ML-DSA keys, does not fit in one. A note holds no labels or names.

Version 1, written by earlier changes, has no `signer_key` inputs: each `signer_set` lists its members as `{"publicKey":"...","weight":1}`, and every set the writer knew is a `signer_set`. `readCompositionNote` still reads it into the same shape, with `version: 1`, and `POST /v1/proposals` refuses it for a new proposal.

`readCompositionNote(transactionData)` reads the note. It returns null when the transaction calls no alias function or carries no note. It throws a `SignerChangeError`, with a `reason`, when the transaction carries a note but is not a well-formed change: an input that is not exactly what `compositionNote` writes, an input nothing uses, a note that mixes versions, commands other than one `add` and one `remove` on the account's alias set, a removed set or added composition missing from the note, `signer_key` inputs that are not the members of those two sets once each and in order before the set inputs, another set written in full, or a failure of rule 1 or 2 below.

`checkSignerChange(transactionData, aliases)` applies the four rules and returns the change, with its `oldSet` and `newSet`:

1. The note's account is the transaction's sender.
2. Each signer set in the note rebuilds its stated address, and so does each key.
3. The note's `before` equals `aliases`, the alias set from a node you pick. For an executed change, pass the note's own `before`, since the chain no longer holds that state.
4. The note's `after` equals `aliases` with the transaction's alias calls applied.

`signerChangeProof(change, signedKeys)` says whether the members of the new set whose keys signed, staying or new, meet the new threshold by their new weights (`met`), and lists the members of the new set that have not signed (`notSigned`). `proofWeight` returns the weight alone.

Check the bytes yourself with these before you sign or show a change, and never trust what the API says about one. `signerChange` on a proposal is only the API's reading of the bytes. `SignerChange` from `@mysten/sagat` is the checked change `checkSignerChange` returns; `ProposalSignerChange` from `@mysten/sagat/v1` is that reading.

### What the API does

`POST /v1/proposals` treats alias calls with a composition note as a signer change. It checks the change against the alias set it just read and the signers acting on the network, then writes the new signer set, its members and its link to the account. A composition it already holds is linked as it is. It refuses:

- with a 400: a note that does not check; a version 1 note; a change built against an alias set that has changed since; bytes whose expiration does not name the network's chain, or has no last epoch by the end of the next one; an old set the API cannot identify as acting; a new composition outside the limits on signers and weights; another pending proposal of the account and network that calls `0x2::address_alias`, unless its expiration epoch has passed; and `labels` on any proposal but a signer change;
- with a 403: a proposer who is not an accepted signer of the old set who stays in the new one.

`signerChange` on a proposal holds `removes`, the set the change replaces, and `adds`, the set it adds. Both are null when the note does not check, in which case the change is never ready. `labels` lists the account's labels for the keys the change adds, each `{ address, label }`, with the key in `publicKeys`. It is filled only when the request carries a session whose key signs for the account, and is empty otherwise.

`signerSets` holds only the set the change replaces, flagged `acting`: while the change is pending, only while that set acts; once it is no longer pending, as the change describes it, so an executed change still shows the set it replaced. When that set is not the original set, the original set follows with `acting: false` and `currentWeight: 0`, so a key the change adds can rebuild the account's address. `ready` is true once the replaced set reaches its threshold and `signerChangeProof` over the stored signatures is met.

A key of the set the change replaces may vote on it, accepted or not, and so may a key of the set it adds; anyone else gets a 403. A vote from a key the change adds is stored like any other. It never counts toward the replaced set's threshold and is not combined at execution, but it can be what makes the change ready: it shows that the key is live and saw this exact change. When the change is recorded as executed, a key it adds that voted on it has accepted the account and gets no invitation: the audit log holds an `account.accepted` row with the change's digest as `subject` and the proof `{ kind: 'signer_change.sign', version: 1, signature }`, the signature from the vote, which `verifyAcceptedBySignerChange` from `@mysten/sagat` checks against the change's proposal and the account you read the row for. A key at the limit of accounts stays invited. While that set acts, only an accepted signer of it who stays in the new one may cancel the change: a key that is not an accepted signer of the account gets the 403 any cancel gives it, and an accepted signer who does not stay gets a 403. Once the set no longer acts, the change can never execute, and any accepted signer may cancel it. Removing a proposer never cancels a signer change.

The legacy routes never serve a signer change, also while it is pending. Create, `GET /proposals/digest/:digest`, vote and cancel answer with a 409 that points at `/v1`, and the list leaves the change out. `verify` and `verify-by-digest` stay open.

## Checklist

- [ ] New SDK installed, or `/v1` prefix added to direct calls
- [ ] `multisigAddress` replaced everywhere
- [ ] Renamed SDK calls and types
- [ ] Vote, cancel and verify called by digest, not by id
- [ ] Accept and reject messages updated, if built by hand
- [ ] Cancel message updated, if built by hand
- [ ] Execution code picks one signer set and filters signatures
- [ ] Signer changes checked with the SDK before signing or showing them, and executed only once `ready` is true, if you rotate signers
- [ ] Any reader of `currentWeight`, `totalWeight`, or `multisig` moved to `signerSets`, of `hasReachedThreshold` to `ready`, and of a numeric `status` to its name
- [ ] Tested against testnet
