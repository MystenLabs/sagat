// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Contract test for the `/v1` routes.
 *
 * Drives every `/v1` route, records each response, and compares the
 * normalized recording with `contract/v1-contract.json`, as the legacy
 * contract test does. `/v1` is not frozen: a change to a response is meant
 * to show up here. Regenerate with `UPDATE_CONTRACT=1 bun test
 * test/v1-contract` and commit the fixture diff. See contract/README.md.
 */
import { join } from 'node:path';
import { toBase58 } from '@mysten/sui/utils';
import { setDefaultTimeout, test } from 'bun:test';
import { type Hono } from 'hono';

import { LIMITS } from '../src/constants/limits';
import {
	ApiTestFramework,
	buildTransfer,
	executeProposal,
	newUser,
	refusal,
	seededUser,
} from './framework/api-test-framework';
import {
	expectContract,
	recordingApp,
	type RecordedCall,
} from './framework/contract';
import {
	createTestApp,
	setupSharedTestEnvironment,
} from './setup/shared-test-setup';
import {
	addressOf,
	compositionOf,
	enableSignerChanges,
	gasCoins,
	proposeCastChange,
} from './setup/signer-changes';
import {
	answer,
	changeProposer,
} from './setup/v1-accounts';

setupSharedTestEnvironment();
setDefaultTimeout(120_000);

const CONTRACT_FILE = join(
	__dirname,
	'contract/v1-contract.json',
);

// A digest no proposal has.
const UNKNOWN = toBase58(new Uint8Array(32).fill(1));

/**
 * The `/v1` flow. Keep the order stable: placeholders depend on it. Returns
 * the values that are the same on every run, which the fixture keeps as they are.
 */
async function driveV1Routes(app: Hono) {
	const framework = new ApiTestFramework(app);
	const [k1, k2, k4, k5, k6, bot, outsider] = [
		1, 2, 4, 5, 6, 7, 8,
	].map(seededUser);
	// Random, so the treasury is a new address on every run: its signer change stays on chain.
	const k3 = newUser();

	// Treasury: 2-of-3 of k1, k2, k3, funded; k3 has not answered yet.
	const session = await framework.connectedSession(k1, k2);
	const { address: A } = await session.createMultisig(
		[k1, k2, k3],
		2,
		{
			name: 'Treasury',
			labels: ['Ops key', null, 'Cold key'],
			fund: true,
		},
	);
	const coins = await gasCoins(A, 4);
	const k3Session = await framework.connectedSession(k3);
	await k3Session.v1.getInvitations('localnet');
	await answer(framework, k3, A, 'accept');

	// An unnamed account that k5 rejects.
	const other = await framework.connectedSession(k6);
	const { address: B } = await other.createMultisig(
		[k6, k5],
		2,
	);
	await answer(framework, k5, B, 'reject');
	await (
		await framework.connectedSession(k5)
	).v1.getInvitations('localnet', { showRejected: true });
	await session.v1.getAccounts('localnet');

	// An executed proposal: enabling signer changes.
	await enableSignerChanges(session, A, [k1, k2], coins[0]);

	// A proposer's transfer, a member's transfer and a signer change, pending together.
	await changeProposer(
		framework,
		'add',
		k1,
		A,
		bot.address,
	);
	const botTransfer = await session.createProposal(
		bot,
		A,
		'localnet',
		await buildTransfer(A, { gasCoin: coins[1] }),
		'Pay vendor',
	);
	const transfer = await session.createProposal(
		k1,
		A,
		'localnet',
		await buildTransfer(A, { gasCoin: coins[2] }),
		'Pay rent',
	);
	const S1 = compositionOf([k1, k2, k3], 2);
	const S2 = compositionOf([k1, k2, k4], 2);
	const change = await proposeCastChange(
		session,
		{ k1, k2, k3, k4, A, S1, S2, S3: S1 },
		S2,
		{ labels: [null, null, 'New key'], gasCoin: coins[3] },
	);
	await session.v1.getAccount(A, 'localnet');
	const firstPage = await session.v1.getProposals({
		accountAddress: A,
		network: 'localnet',
		perPage: 2,
	});
	await session.v1.getProposals({
		accountAddress: A,
		network: 'localnet',
		perPage: 2,
		nextCursor: firstPage.nextCursor!,
	});

	// Cancelled by a member, and by removing the proposer.
	await session.cancelProposal(k1, transfer);
	await changeProposer(
		framework,
		'remove',
		k1,
		A,
		bot.address,
	);
	await session.v1.getProposalByDigest(botTransfer.digest);

	// The signer change, signed by the new key and k2, executed and verified.
	await session.voteOnProposal(
		k4,
		change.digest,
		change.transactionBytes,
	);
	const ready = await session.voteOnProposal(
		k2,
		change.digest,
		change.transactionBytes,
	);
	await executeProposal(
		ready,
		ready.signerSets.find(
			(set) => set.currentWeight >= set.threshold,
		)!,
	);
	await session.v1.verifyProposalByDigest(change.digest);
	await session.v1.getAccount(A, 'localnet');
	await k3Session.v1.getAccounts('localnet');

	// One refusal of each kind.
	await refusal(
		framework.createSession().v1.getAccounts('localnet'),
	);
	await session.request(
		'/v1/accounts/not-an-address?network=localnet',
	);
	await refusal(
		(
			await framework.connectedSession(outsider)
		).v1.getAccount(A, 'localnet'),
	);
	await refusal(session.v1.getProposalByDigest(UNKNOWN));
	await session.post('/v1/proposals', {
		transactionBytes: 'a'.repeat(
			LIMITS.maxRequestBodyBytes,
		),
	});

	return [
		...[k1, k2, k4, k5, k6, bot].flatMap((user) => [
			user.publicKey,
			user.address,
		]),
		B,
		addressOf(S2),
		UNKNOWN,
	];
}

test('/v1 routes keep their JSON contract', async () => {
	const calls: RecordedCall[] = [];
	const literal = await driveV1Routes(
		recordingApp(await createTestApp(), calls),
	);
	expectContract(
		calls.filter((call) => call.route.includes(' /v1/')),
		CONTRACT_FILE,
		'UPDATE_CONTRACT',
		{ literal, signatureSchemes: true },
	);
});
