# Contract fixtures

`v1-contract.json` is the JSON contract of the `/v1` routes. `v1-contract.test.ts` drives every `/v1` route in one flow (accounts, invitations, proposers, proposals, an executed and a cancelled proposal, a signer change, and one refusal of each status), normalizes the responses, and compares them with this file call by call.

The test's keys are seeded (`seededUser(n)` in `framework/api-test-framework.ts`, a secret key of 32 bytes of `n`), so public keys and addresses appear as they are: the members', the proposer's, the unnamed account's and the new signer set's. The exception is the treasury: one of its keys is random, because the treasury's signer change stays on the local chain and the next run against the same network needs a new address. The treasury's address and that key stay placeholders.

Normalization is shared with the legacy contract test (`framework/contract.ts`). Values that come from the chain or the clock become placeholders numbered in order of first appearance: `<address:n>`, `<publicKey:n>`, `<signature:ed25519:n>` (with the signature scheme), `<digest:n>`, `<txBytes:n>`, `<id:n>` (`<id:n:string>` when sent as a string, like a cursor), `<eventId:n>`, `<proofSignature:ed25519:n>` and `<timestamp>`. Field names, field order, nulls, status codes and every other value are compared as recorded.

Every value is checked to have its kind's format before it is kept or replaced, with the Sui SDK's parsers: a full address, a public key with its scheme flag, a serialized signature, a transaction digest, transaction data, an integer id, an ISO timestamp. A value that fails its check fails the test with the kind, the field and the call, so a format change (a key in hex, a signature without its scheme flag) does not hide behind a placeholder.

Unlike the legacy routes, `/v1` is not frozen. A change to a `/v1` response is meant to show up here: regenerate the fixture and commit the diff in the same pull request, so the reviewer sees the shape change.

```bash
cd api
UPDATE_CONTRACT=1 bun test ./test/v1-contract.test.ts
git diff test/contract/
```

The test needs the local Sui network, like the other e2e tests. If you change the calls the test makes, the placeholders shift too: check that the diff only reflects what you changed.
