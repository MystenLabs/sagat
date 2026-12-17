// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { ProposalStatus as LegacyProposalStatus } from '@mysten/sagat';
import { toBase58 } from '@mysten/sui/utils';
import {
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test';

import { ProposalStatus } from '../src/db/schema';
import {
	lookUpOnChain,
	provesNeverExecuted,
	watermarksOf,
	type NodeWatermarks,
} from '../src/services/onchain-outcomes.service';
import { checkpointTimeOf } from '../src/utils/client';
import {
	ApiTestFramework,
	buildTransfer,
	refusal,
	withExpiration,
} from './framework/api-test-framework';
import {
	createTestApp,
	setupSharedTestEnvironment,
} from './setup/shared-test-setup';
import { getLocalClient } from './setup/sui-network';
import {
	insertProposal,
	offlineTransfer,
	outcomesOf,
} from './setup/v1-proposals';

const client = getLocalClient();

setupSharedTestEnvironment();

// When the current epoch started, and an expiration through it that also ends at `maxTimestamp`.
const currentEpoch = async () => {
	const [{ chainIdentifier }, { systemState }] =
		await Promise.all([
			client.getChainIdentifier(),
			client.getCurrentSystemState(),
		]);
	return {
		startMs: BigInt(systemState.epochStartTimestampMs),
		until: (maxTimestamp: bigint) => ({
			ValidDuring: {
				minEpoch: systemState.epoch,
				maxEpoch: systemState.epoch,
				minTimestamp: null,
				maxTimestamp: String(maxTimestamp),
				chain: chainIdentifier,
				nonce: 0,
			},
		}),
	};
};

// Offline transfer bytes from `sender` that expired before the current epoch started.
const expiredTransfer = async (sender: string) => {
	const epoch = await currentEpoch();
	return withExpiration(
		await offlineTransfer(sender),
		epoch.until(epoch.startMs - 1n),
	);
};

describe('provesNeverExecuted', () => {
	const createdAt = new Date('2026-12-01T00:00:00.000Z');
	const proof = {
		nodeEpoch: 12n,
		lastEpoch: 10n,
		lowestCheckpointAt: createdAt.getTime(),
		createdAt,
	};

	test('takes a node a whole epoch past the last one the transaction could run in', () => {
		expect(provesNeverExecuted(proof)).toBe(true);
		expect(
			provesNeverExecuted({ ...proof, nodeEpoch: 11n }),
		).toBe(false);
	});

	test('takes a node that still holds the checkpoints from the proposal’s creation on', () => {
		expect(
			provesNeverExecuted({
				...proof,
				lowestCheckpointAt: createdAt.getTime() + 1,
			}),
		).toBe(false);
	});
});

describe('watermarksOf', () => {
	test('proves nothing without both headers', () => {
		expect(
			watermarksOf({
				'x-sui-epoch': '3',
				'x-sui-lowest-available-checkpoint': '120',
			}),
		).toEqual({ epoch: 3n, lowestCheckpoint: 120n });
		expect(watermarksOf({ 'x-sui-epoch': '3' })).toBeNull();
		expect(
			watermarksOf({
				'x-sui-epoch': '',
				'x-sui-lowest-available-checkpoint': '120',
			}),
		).toBeNull();
	});

	test('reads them from a node’s not-found answer', async () => {
		const answer = await lookUpOnChain(
			'localnet',
			toBase58(new Uint8Array(32).fill(7)),
		);
		const { systemState } =
			await client.getCurrentSystemState();

		expect(answer).toEqual({
			notFound: {
				epoch: BigInt(systemState.epoch),
				lowestCheckpoint: expect.any(BigInt),
			},
		});
		const { notFound } = answer as {
			notFound: NodeWatermarks;
		};
		expect(
			await checkpointTimeOf(
				'localnet',
				notFound.lowestCheckpoint,
			),
		).toBeLessThanOrEqual(Date.now());
	});
});

describe('Expired proposals', () => {
	let framework: ApiTestFramework;

	beforeEach(async () => {
		framework = new ApiTestFramework(await createTestApp());
	});

	test('a transaction that expired is refused, one that expires as the epoch starts is not', async () => {
		const { session, users, multisig } =
			await framework.createFundedVerifiedMultisig(2, 2);
		const epoch = await currentEpoch();
		const transfer = await buildTransfer(multisig.address);
		const expiringBy = (maxTimestamp: bigint) =>
			withExpiration(transfer, epoch.until(maxTimestamp));

		expect(
			await refusal(
				session.createProposal(
					users[0],
					multisig.address,
					'localnet',
					await expiringBy(epoch.startMs - 1n),
				),
			),
		).toEqual({
			status: 400,
			message:
				'The transaction has expired. Build it again.',
		});
		await session.createProposal(
			users[0],
			multisig.address,
			'localnet',
			await expiringBy(epoch.startMs),
		);
	});

	test('an under-signed proposal that expired gets past the threshold check on verify, and stays pending until the chain proves it never ran', async () => {
		const { session, users, multisig } =
			await framework.createFundedVerifiedMultisig(2, 2);
		const unexpired = await insertProposal(
			multisig.address,
			'localnet',
			users[0].keypair.toSuiAddress(),
		);
		const expired = await insertProposal(
			multisig.address,
			'localnet',
			users[0].keypair.toSuiAddress(),
			{
				transactionBytes: await expiredTransfer(
					multisig.address,
				),
			},
		);

		expect(
			await refusal(
				session.client.verifyProposalByDigest(
					unexpired.digest,
				),
			),
		).toEqual({
			status: 400,
			message: 'Proposal is not ready to execute',
		});
		// On a network's first epochs no node can prove it yet.
		expect(
			await refusal(
				session.client.verifyProposalByDigest(
					expired.digest,
				),
			),
		).toEqual({
			status: 400,
			message: 'The transaction has not been executed yet.',
		});
		expect(
			await outcomesOf([unexpired.id, expired.id]),
		).toEqual([
			{ status: ProposalStatus.PENDING, executedVia: null },
			{ status: ProposalStatus.PENDING, executedVia: null },
		]);
	});

	test('expired proposals the chain cannot prove never ran still count against the pending limit', async () => {
		const { session, users, multisig } =
			await framework.createFundedVerifiedMultisig(2, 2);
		const expired = [];
		for (let i = 0; i < 10; i++)
			expired.push(
				await insertProposal(
					multisig.address,
					'localnet',
					users[0].keypair.toSuiAddress(),
					{
						transactionBytes: await expiredTransfer(
							multisig.address,
						),
					},
				),
			);

		expect(
			await refusal(
				session.proposeTransfer(users[0], multisig.address),
			),
		).toEqual({
			status: 400,
			message:
				'You cannot have more than 10 pending proposals at the same time. Please cancel or execute some proposals before proceeding.',
		});
		expect(
			new Set(
				(await outcomesOf(expired.map((p) => p.id))).map(
					(row) => row.status,
				),
			),
		).toEqual(new Set([ProposalStatus.PENDING]));
	});

	test('the legacy routes show an expired proposal as cancelled, and /v1 as expired', async () => {
		const { session, users, multisig } =
			await framework.createFundedVerifiedMultisig(2, 2);
		const proposal = await insertProposal(
			multisig.address,
			'localnet',
			users[0].keypair.toSuiAddress(),
			{ status: ProposalStatus.EXPIRED },
		);

		expect(
			(
				await session.client.getProposalByDigest(
					proposal.digest,
				)
			).status,
		).toBe(LegacyProposalStatus.CANCELLED);
		expect(
			(
				await session.client.getProposals(
					multisig.address,
					'localnet',
					{ status: LegacyProposalStatus.CANCELLED },
				)
			).data.map((row) => [row.digest, row.status]),
		).toEqual([
			[proposal.digest, LegacyProposalStatus.CANCELLED],
		]);
		expect(
			await refusal(
				session.client.getProposals(
					multisig.address,
					'localnet',
					{ status: LegacyProposalStatus.EXPIRED },
				),
			),
		).toEqual({ status: 400, message: 'Invalid status' });

		expect(
			(
				await session.v1.getProposals({
					accountAddress: multisig.address,
					network: 'localnet',
					status: 'EXPIRED',
				})
			).proposals.map((row) => [row.digest, row.status]),
		).toEqual([[proposal.digest, 'EXPIRED']]);
	});
});
