// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Golden test for the frozen legacy API contract.
 *
 * Drives the legacy routes through the old SDK, records every response, and
 * compares the normalized recording with `golden/legacy-contract.json`.
 * Values that change between runs (addresses, keys, signatures, digests,
 * transaction bytes, ids, timestamps) are replaced with placeholders; field
 * names, field order, nulls and every other value must match exactly.
 *
 * A failure means a legacy response changed. Fix the route, or, if the change
 * is intended, regenerate with `UPDATE_GOLDEN=1 bun test test/legacy-contract`
 * and commit the fixture diff. See golden/README.md.
 */
import { join } from 'node:path';
import { ProposalStatus } from '@mysten/sagat';
import { Transaction } from '@mysten/sui/transactions';
import { test } from 'bun:test';
import { type Hono } from 'hono';

import {
	ApiTestFramework,
	newUser,
	type TestSession,
	type TestUser,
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
import { getLocalClient } from './setup/sui-network';

setupSharedTestEnvironment();

const GOLDEN_FILE = join(
	__dirname,
	'golden/legacy-contract.json',
);

/** A transfer of `amount` MIST from the multisig to `recipient`, proposed by `proposer`. */
async function proposeTransfer(
	session: TestSession,
	proposer: TestUser,
	multisigAddress: string,
	recipient: string,
	amount: number,
	description?: string,
) {
	const tx = new Transaction();
	tx.setSender(multisigAddress);
	const [coin] = tx.splitCoins(tx.gas, [amount]);
	tx.transferObjects([coin], recipient);
	const transactionBytes = (
		await tx.build({ client: getLocalClient() })
	).toBase64();
	return session.legacyPropose(
		proposer,
		multisigAddress,
		transactionBytes,
		description,
	);
}

/** The legacy flow. Keep the order stable: placeholders depend on it. */
async function driveLegacyRoutes(app: Hono) {
	const framework = new ApiTestFramework(app);

	// Treasury: 2-of-3, funded, all members accepted, plus a proposer.
	const { session, users } =
		await framework.createAuthenticatedSession(3);
	const client = session.client;
	await client.registerAddresses();
	const multisig = await session.createMultisig(users, 2, {
		name: 'Treasury',
		labels: ["Alice's Ledger", null, 'Ops key'],
		fund: true,
	});
	for (const user of users.slice(1))
		await session.acceptMultisig(user, multisig.address);
	const bot = newUser();
	await session.addProposer(
		users[0],
		bot.address,
		multisig.address,
	);
	await client.getMultisig(multisig.address);
	await client.getMultisigConnections();

	// An unnamed multisig: one invitee rejects, the other accepts.
	const { session: other, users: invitees } =
		await framework.createAuthenticatedSession(2);
	const otherClient = other.client;
	await otherClient.registerAddresses();
	const pending = await session.createMultisig(
		[users[0], invitees[0], invitees[1]],
		2,
	);
	await otherClient.getInvitations(invitees[0].publicKey);
	await other.rejectMultisig(invitees[1], pending.address);
	await otherClient.getInvitations(invitees[1].publicKey, {
		showRejected: true,
	});
	await other.acceptMultisig(invitees[0], pending.address);
	await otherClient.getMultisigConnections();

	// Proposal by a member: vote, list, read, cancel, verify.
	const first = await proposeTransfer(
		session,
		users[0],
		multisig.address,
		users[2].address,
		1000,
		'pay vendor',
	);
	await session.legacyVote(users[1], first);
	await client.getProposals(
		multisig.address,
		'localnet',
		{},
	);
	await client.getProposalByDigest(first.digest);
	await session.legacyCancel(
		users[0],
		first,
		first.multisigAddress,
	);
	await client.verifyProposal(first.id);
	await client.verifyProposalByDigest(first.digest);

	// Proposal by the proposer (not a member), then remove the proposer.
	const second = await proposeTransfer(
		session,
		bot,
		multisig.address,
		users[2].address,
		2000,
	);
	await client.getProposals(multisig.address, 'localnet', {
		status: ProposalStatus.PENDING,
	});
	await client.getProposalByDigest(second.digest);
	await session.removeProposer(
		users[0],
		bot.address,
		multisig.address,
	);
	await client.getMultisig(multisig.address);
}

test('legacy routes keep their JSON contract', async () => {
	const calls: RecordedCall[] = [];
	await driveLegacyRoutes(
		recordingApp(await createTestApp(), calls),
	);
	expectContract(calls, GOLDEN_FILE, 'UPDATE_GOLDEN');
});
