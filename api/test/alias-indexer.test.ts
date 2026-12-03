// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// The indexer against a local network: what it mirrors, records and settles.

import {
	buildAdd,
	buildEnable,
	buildRemove,
	deriveAliasesObjectId,
} from '@mysten/sagat';
import { type Transaction } from '@mysten/sui/transactions';
import { toBase64 } from '@mysten/sui/utils';
import {
	afterAll,
	beforeAll,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';

import { db } from '../src/db';
import {
	ProposalStatus,
	SchemaAccountAliasState,
} from '../src/db/schema';
import { lockAccount } from '../src/db/transaction';
import { createAliasSetLoaders } from '../src/loaders/alias-set.loader';
import {
	aliasChangesApplied,
	aliasChangesStored,
	indexerStops,
} from '../src/metrics';
import {
	mirrorAliasSet,
	refreshAliases,
} from '../src/services/aliases.service';
import { listTiedAccounts } from '../src/services/signers.service';
import { fetchAliasSet } from '../src/utils/aliases';
import {
	ApiTestFramework,
	executeProposal,
	newUser,
} from './framework/api-test-framework';
import {
	aliasStateOf,
	mirrorOf,
} from './setup/acting-sets';
import {
	aliasEventsOf,
	createAccount,
	createEnabledAccount,
	createStranger,
	holdAliasState,
	KEY,
	startIndexer,
	storedState,
	until,
	untilApplied,
	untilState,
	type TestIndexer,
} from './setup/alias-indexer';
import {
	build,
	execute,
	send,
} from './setup/localnet-transactions';
import { metricValue, rpcCalls } from './setup/rpc-calls';
import {
	createTestApp,
	setupSharedTestEnvironment,
} from './setup/shared-test-setup';
import {
	createCast,
	gasCoins,
	proposeCastChange,
} from './setup/signer-changes';
import { getLocalClient } from './setup/sui-network';
import { untilBackendsWaitOnALock } from './setup/test-db';
import {
	insertProposal,
	outcomesOf,
} from './setup/v1-proposals';

setupSharedTestEnvironment();
setDefaultTimeout(60_000);

const client = getLocalClient();

let framework: ApiTestFramework;
let indexer: TestIndexer;

beforeAll(async () => {
	framework = new ApiTestFramework(await createTestApp());
	indexer = startIndexer();
	await untilState('following');
});

afterAll(() => indexer?.stop());

const addAlias =
	(account: string, alias: string) => (tx: Transaction) =>
		buildAdd(tx, { account, alias });

const written = async () => ({
	stored:
		(await metricValue(aliasChangesStored, {
			network: 'localnet',
		})) ?? 0,
	applied:
		(await metricValue(aliasChangesApplied, {
			network: 'localnet',
		})) ?? 0,
});

test('a change made outside the app is mirrored, and its event names its transaction', async () => {
	const { account, signer, enabled } =
		await createEnabledAccount(framework);
	await untilApplied(account, enabled);
	const before = await written();
	const alias = newUser().address;

	const digest = await send(
		account,
		signer,
		addAlias(account, alias),
	);
	await untilApplied(account, digest);

	const onChain = await fetchAliasSet(client, account);
	const { Transaction: tx } = await client.getTransaction({
		digest,
	});
	const mirror = await mirrorOf(account);
	expect(mirror.state).toMatchObject({
		exists: true,
		observedVersion: Number(onChain.version),
	});
	expect(mirror.state.observedAt).toEqual(
		new Date(tx!.timestampMs!),
	);
	expect(mirror.aliases).toEqual([account, alias].sort());
	expect(mirror.events).toEqual([
		expect.objectContaining({
			action: 'alias.added',
			actor: 'system',
			subject: alias,
			network: 'localnet',
			proof: {
				kind: 'chain',
				digest,
				objectVersion: onChain.version!,
			},
		}),
	]);
	// Other tests share the network.
	await until('it is counted', async () => {
		const { stored, applied } = await written();
		return (
			stored > before.stored &&
			applied === before.applied + 1
		);
	});
});

test('the aliases of an address that is no account are mirrored with no event, and it is in no listing', async () => {
	const key = newUser();
	const session = await framework.connectedSession(key);
	const account = await session.createMultisig(
		[key, newUser()],
		1,
	);
	const before = await written();
	const { address, signer } = await createStranger();

	const digest = await send(
		address,
		signer,
		addAlias(address, account.address),
	);
	await untilApplied(address, digest);

	const mirror = await mirrorOf(address);
	expect(mirror.aliases).toEqual(
		[address, account.address].sort(),
	);
	expect(mirror.events).toEqual([]);
	await until(
		'both sets are counted',
		async () =>
			(await written()).stored >= before.stored + 2,
	);
	expect((await written()).applied).toBe(before.applied);

	const { accounts, removed } =
		await session.v1.getAccounts('localnet');
	expect(accounts.map((entry) => entry.address)).toEqual([
		account.address,
	]);
	expect(removed).toEqual([]);
	expect(
		(await session.v1.getInvitations('localnet'))
			.invitations,
	).toEqual([]);
	// Nor is it refreshed for them.
	for (const accepted of [true, false])
		expect(
			await listTiedAccounts(
				[key.publicKey],
				'localnet',
				accepted,
			),
		).toEqual(accepted ? [account.address] : []);
});

test('an older set never replaces a newer one of an address that is no account', async () => {
	const { address, enabled } = await createStranger();
	await untilApplied(address, enabled);
	const { state } = await mirrorOf(address);

	expect(
		await mirrorAliasSet(
			address,
			'localnet',
			{
				exists: true,
				objectId: deriveAliasesObjectId(address),
				version: String(state.observedVersion! - 1),
				previousTransaction: enabled,
				aliases: [newUser().address],
			},
			new Date(),
		),
	).toBe(false);

	const mirror = await mirrorOf(address);
	expect(mirror.state).toEqual(state);
	expect(mirror.aliases).toEqual([address]);
});

test('an account’s first refresh keeps a newer set that is stored while it runs', async () => {
	const { account } = await createEnabledAccount(framework);
	await indexer.stop();
	await db
		.delete(SchemaAccountAliasState)
		.where(aliasStateOf(account, 'localnet'));

	const refreshed = await db.transaction(async (tx) => {
		await tx.insert(SchemaAccountAliasState).values({
			accountAddress: account,
			network: 'localnet',
			exists: true,
			observedVersion: Number.MAX_SAFE_INTEGER,
			observedAt: new Date(),
		});
		const refreshed = refreshAliases(
			[account],
			'localnet',
			createAliasSetLoaders(),
		);
		await untilBackendsWaitOnALock(db);
		// Wrapped, as returning it bare would make the transaction wait for it.
		return { done: refreshed };
	});

	try {
		expect(await refreshed.done).toMatchObject([
			{
				outcome: 'kept',
				version: String(Number.MAX_SAFE_INTEGER),
			},
		]);
	} finally {
		indexer = startIndexer();
	}
});

test('changes made while the indexer is down each get their own event when it starts again, and nothing from before is read again', async () => {
	const stranger = await createStranger();
	const { account, signer } =
		await createEnabledAccount(framework);
	const w = newUser().address;
	// Its token is saved after the one of the stranger's change.
	const last = await send(
		account,
		signer,
		addAlias(account, w),
	);
	await untilApplied(account, last);
	await indexer.stop();
	// A second fill from the start of the chain would mirror it again.
	await db
		.delete(SchemaAccountAliasState)
		.where(aliasStateOf(stranger.address, 'localnet'));
	const x = newUser().address;
	const added = await send(
		account,
		signer,
		addAlias(account, x),
	);
	const removed = await send(account, signer, (tx) =>
		buildRemove(tx, { account, alias: x }),
	);

	indexer = startIndexer();
	await untilApplied(account, removed);

	expect(
		(await mirrorOf(stranger.address)).state,
	).toBeUndefined();
	expect(await aliasEventsOf(account)).toEqual([
		{ action: 'alias.added', subject: w, digest: last },
		{ action: 'alias.added', subject: x, digest: added },
		{
			action: 'alias.removed',
			subject: x,
			digest: removed,
		},
	]);
});

test('several alias calls in one transaction are mirrored as the set it left', async () => {
	const { account, signer } =
		await createEnabledAccount(framework);
	const [x, y] = [newUser().address, newUser().address];

	const digest = await send(account, signer, (tx) => {
		addAlias(account, x)(tx);
		addAlias(account, y)(tx);
		buildRemove(tx, { account, alias: x });
	});
	await untilApplied(account, digest);

	expect((await mirrorOf(account)).aliases).toEqual(
		[account, y].sort(),
	);
	expect(await aliasEventsOf(account)).toEqual([
		{ action: 'alias.added', subject: y, digest },
	]);
});

test('an alias that another command computes is mirrored as the chain holds it', async () => {
	const { account, signer } =
		await createEnabledAccount(framework);
	const alias = newUser().address;

	const digest = await send(account, signer, (tx) => {
		tx.moveCall({
			target: '0x2::address_alias::add',
			arguments: [
				tx.object(deriveAliasesObjectId(account)),
				tx.moveCall({
					target: '0x2::address::from_u256',
					arguments: [tx.pure.u256(BigInt(alias))],
				}),
			],
		});
	});
	await untilApplied(account, digest);

	expect((await mirrorOf(account)).aliases).toEqual(
		[account, alias].sort(),
	);
});

// Two proposals of the same call, both built before either runs, so the second one aborts.
const runTwice = async (
	account: string,
	signer: Awaited<
		ReturnType<typeof createAccount>
	>['signer'],
	fill: (tx: Transaction) => void,
) => {
	const coins = await gasCoins(account, 2);
	const transactions = await Promise.all(
		coins.map((coin) => build(account, fill, coin)),
	);
	const proposals = [];
	for (const bytes of transactions)
		proposals.push(
			await insertProposal(account, 'localnet', account, {
				transactionBytes: toBase64(bytes),
			}),
		);
	const results = [];
	for (const bytes of transactions)
		results.push(
			await execute(bytes, await signer.sign(bytes)),
		);
	expect(results.map(({ $kind }) => $kind)).toEqual([
		'Transaction',
		'FailedTransaction',
	]);
	return proposals;
};

const oneOfEach = (account: string) => [
	{ status: ProposalStatus.SUCCESS, executedVia: account },
	{ status: ProposalStatus.FAILURE, executedVia: account },
];

test('a proposal that ran is settled, and one that failed is settled as failed, with no set change and no event', async () => {
	const { account, signer } =
		await createEnabledAccount(framework);
	const alias = newUser().address;

	const proposals = await runTwice(
		account,
		signer,
		addAlias(account, alias),
	);
	const [succeeded, failed] = proposals.map(
		({ digest }) => digest,
	);
	await untilApplied(account, failed);

	expect((await mirrorOf(account)).aliases).toEqual(
		[account, alias].sort(),
	);
	expect(await aliasEventsOf(account)).toEqual([
		{
			action: 'alias.added',
			subject: alias,
			digest: succeeded,
		},
	]);
	expect(
		await outcomesOf(proposals.map(({ id }) => id)),
	).toEqual(oneOfEach(account));
});

test('a signer change executed outside the app is settled, with no other proposal looked up, and a new key that signed it is accepted', async () => {
	const session = framework.createSession();
	const cast = await createCast(session);
	const { k2, k4, A, S2 } = cast;
	const { digest, transactionBytes } =
		await proposeCastChange(session, cast, S2);
	await session.voteOnProposal(
		k4,
		digest,
		transactionBytes,
	);
	const ready = await session.voteOnProposal(
		k2,
		digest,
		transactionBytes,
	);
	await insertProposal(A, 'localnet', A, {
		transactionBytes: toBase64(
			await build(A, addAlias(A, newUser().address)),
		),
		status: ProposalStatus.CANCELLED,
	});
	const before = await rpcCalls('getTransaction');

	await executeProposal(
		ready,
		ready.signerSets.find(({ address }) => address === A)!,
	);
	await untilApplied(A, digest);

	expect(await rpcCalls('getTransaction')).toBe(before);
	expect(
		await session.v1.getProposalByDigest(digest),
	).toMatchObject({ status: 'SUCCESS', executedVia: A });
	expect((await mirrorOf(A)).events).toContainEqual(
		expect.objectContaining({
			action: 'account.accepted',
			actor: k4.address,
			subject: digest,
		}),
	);
});

test('a proposal is settled although its set is already mirrored', async () => {
	const { account, signer, enabled } =
		await createEnabledAccount(framework);
	await untilApplied(account, enabled);
	await indexer.stop();
	const bytes = await build(
		account,
		addAlias(account, newUser().address),
	);
	await execute(bytes, await signer.sign(bytes));
	await refreshAliases([account], 'localnet');
	const { id, digest } = await insertProposal(
		account,
		'localnet',
		account,
		{ transactionBytes: toBase64(bytes) },
	);

	indexer = startIndexer();
	await until(
		'the proposal is settled',
		async () =>
			(await outcomesOf([id]))[0].status !==
			ProposalStatus.PENDING,
	);

	expect(await outcomesOf([id])).toEqual([
		{
			status: ProposalStatus.SUCCESS,
			executedVia: account,
		},
	]);
	expect(
		(await aliasEventsOf(account)).map(
			(event) => event.digest,
		),
	).toEqual([digest]);
});

test('a failed transaction that wrote no alias object still settles its proposal', async () => {
	const { account, signer } =
		await createAccount(framework);

	const proposals = await runTwice(
		account,
		signer,
		buildEnable,
	);
	const outcomes = () =>
		outcomesOf(proposals.map(({ id }) => id));
	await until('both proposals are settled', async () =>
		(await outcomes()).every(
			({ status }) => status !== ProposalStatus.PENDING,
		),
	);

	expect(await outcomes()).toEqual(oneOfEach(account));
});

test('a chain read that meets a change together with the indexer does not record its event again', async () => {
	const { account, signer, enabled } =
		await createEnabledAccount(framework);
	await untilApplied(account, enabled);
	const alias = newUser().address;
	// Both give up on the lock after a second.
	const refresh = async () => {
		while (true) {
			const [result] = await refreshAliases(
				[account],
				'localnet',
				createAliasSetLoaders(),
			);
			if (result.outcome !== 'failed') return result;
		}
	};

	const { digest, refreshed } = await db.transaction(
		async (tx) => {
			await lockAccount(tx, account);
			const digest = await send(
				account,
				signer,
				addAlias(account, alias),
			);
			const refreshed = refresh();
			await untilBackendsWaitOnALock(db, 2);
			// Wrapped, as returning it bare would make the transaction wait for it.
			return { digest, refreshed: { done: refreshed } };
		},
	);
	await refreshed.done;
	// The indexer reaches it only after the change before.
	const next = newUser().address;
	const nextDigest = await send(
		account,
		signer,
		addAlias(account, next),
	);
	await untilApplied(account, nextDigest);

	expect(await aliasEventsOf(account)).toEqual([
		{ action: 'alias.added', subject: alias, digest },
		{
			action: 'alias.added',
			subject: next,
			digest: nextDigest,
		},
	]);
});

test('what is covered never passes a change that is not stored yet, while following or catching up', async () => {
	const [a, b, c] = [
		await createStranger(),
		await createStranger(),
		await createStranger(),
	];
	await untilApplied(c.address, c.enabled);
	const change = async (of: typeof a) => ({
		address: of.address,
		digest: await send(
			of.address,
			of.signer,
			addAlias(of.address, newUser().address),
		),
	});
	// Other tests on the network may move it up to the change, but not past it.
	const expectCoveredUpTo = async (digest: string) => {
		const { Transaction: tx } = await client.getTransaction(
			{ digest },
		);
		expect(
			(await storedState()).coveredThrough!.getTime(),
		).toBeLessThanOrEqual(tx!.timestampMs!);
	};
	const held = [
		await holdAliasState(a.address),
		await holdAliasState(c.address),
	];
	const [releaseA, releaseC] = held;
	try {
		await change(a);
		await untilBackendsWaitOnALock(db);
		const second = await change(b);
		// Progress frames come meanwhile, and wait behind the change.
		await Bun.sleep(8_000);
		const unstored = await change(c);
		await releaseA();
		await untilApplied(second.address, second.digest);
		await untilBackendsWaitOnALock(db);

		await expectCoveredUpTo(unstored.digest);

		// And again, with the first change met while catching up.
		const stopped = indexer.stop();
		await releaseC();
		await stopped;
		held.push(
			await holdAliasState(a.address),
			await holdAliasState(b.address),
		);
		const [, , releaseMissed] = held;
		const missed = await change(a);
		indexer = startIndexer();
		await untilBackendsWaitOnALock(db);
		const unstoredLater = await change(b);
		await releaseMissed();
		await untilApplied(missed.address, missed.digest);
		await untilBackendsWaitOnALock(db);

		await expectCoveredUpTo(unstoredLater.digest);
	} finally {
		for (const release of held) await release();
	}
});

test('a change whose account stays locked is applied once the lock is gone, with its proposal settled only then', async () => {
	const { account, signer, enabled } =
		await createEnabledAccount(framework);
	await untilApplied(account, enabled);
	const alias = newUser().address;
	const stops = async () =>
		(await metricValue(indexerStops, {
			...KEY,
			reason: 'apply_failed',
		})) ?? 0;
	const before = await stops();
	const bytes = await build(
		account,
		addAlias(account, alias),
	);
	const { id, digest } = await insertProposal(
		account,
		'localnet',
		account,
		{ transactionBytes: toBase64(bytes) },
	);

	await db.transaction(async (tx) => {
		await lockAccount(tx, account);
		await execute(bytes, await signer.sign(bytes));
		await until(
			'the indexer gives up on the lock twice',
			async () => (await stops()) >= before + 2,
		);
		expect(await outcomesOf([id])).toEqual([
			{
				status: ProposalStatus.PENDING,
				executedVia: null,
			},
		]);
	});
	await untilApplied(account, digest);

	expect(await outcomesOf([id])).toEqual([
		{
			status: ProposalStatus.SUCCESS,
			executedVia: account,
		},
	]);
	expect(await aliasEventsOf(account)).toEqual([
		{ action: 'alias.added', subject: alias, digest },
	]);
});
