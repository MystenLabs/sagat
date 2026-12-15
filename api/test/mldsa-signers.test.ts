// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// ML-DSA-65 keys as pod signers through the API, on the local network.

import {
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';

import {
	ApiTestFramework,
	newMldsaUser,
	newUser,
	type TestSession,
	type TestUser,
} from './framework/api-test-framework';
import {
	createTestApp,
	setupSharedTestEnvironment,
} from './setup/shared-test-setup';
import {
	addressOf,
	compositionOf,
	createCast,
	proposeCastChange,
	type Cast,
} from './setup/signer-changes';

setupSharedTestEnvironment();
setDefaultTimeout(60_000);

let framework: ApiTestFramework;

beforeAll(async () => {
	framework = new ApiTestFramework(await createTestApp());
});

const mldsaUsers = (count: number) =>
	Array.from({ length: count }, newMldsaUser);

// A funded pod of `members`, created by a session they are all signed in to, and accepted by each.
const verifiedPod = async (
	members: TestUser[],
	threshold: number,
) => {
	const session = await framework.connectedSession(
		...members,
	);
	const pod = await session.createMultisig(
		members,
		threshold,
		{ fund: true },
	);
	for (const member of members.slice(1))
		await session.acceptMultisig(member, pod.address);
	return { session, address: pod.address };
};

// Proposes a transfer as `proposer`, votes with `voters` until ready, executes and verifies it.
const transferExecutes = async (
	members: TestUser[],
	threshold: number,
	proposer: TestUser,
	voters: TestUser[],
) => {
	const { session, address } = await verifiedPod(
		members,
		threshold,
	);
	const proposal = await session.proposeTransfer(
		proposer,
		address,
	);
	const executed = await session.voteAndExecute(
		voters,
		proposal.digest,
	);
	expect(executed.effects.status.success).toBe(true);
	const verified = await session.v1.getProposalByDigest(
		proposal.digest,
	);
	expect(verified.status).toBe('SUCCESS');
	expect(verified.executedVia).toBe(address);
	return verified;
};

describe('ML-DSA-65 signers', () => {
	test('a 2-of-3 pod of two ML-DSA-65 keys and one Ed25519 key executes a transfer proposed by an ML-DSA-65 key and signed by the Ed25519 key', async () => {
		const [m1, m2] = mldsaUsers(2);
		const ed = newUser();

		const verified = await transferExecutes(
			[m1, m2, ed],
			2,
			m1,
			[ed],
		);

		expect(
			verified.signatures.map((s) => s.publicKey).sort(),
		).toEqual([m1.publicKey, ed.publicKey].sort());
	});

	test('a 7-of-10 pod of ML-DSA-65 keys executes a transfer once seven sign', async () => {
		const members = mldsaUsers(10);

		const verified = await transferExecutes(
			members,
			7,
			members[0],
			members.slice(1),
		);

		expect(verified.signatures).toHaveLength(7);
	});

	test('a session of two ML-DSA-65 keys and one Ed25519 key signs in and reads its pods', async () => {
		const [m1, m2] = mldsaUsers(2);
		const ed = newUser();
		const mldsaPod = await verifiedPod(
			[m1, m2, newMldsaUser()],
			2,
		);
		const edPod = await verifiedPod([ed, newUser()], 2);

		const session = await framework.connectedSession(
			m1,
			m2,
			ed,
		);
		const { accounts, publicKeys } =
			await session.v1.getAccounts('localnet');

		expect(accounts.map((a) => a.address).sort()).toEqual(
			[mldsaPod.address, edPod.address].sort(),
		);
		expect(publicKeys[m1.address]).toBe(m1.publicKey);
		expect(session.cookie.length).toBeLessThan(4096);
	});
});

describe('a signer change from Ed25519 keys to ML-DSA-65 keys and back', () => {
	const newKeys = mldsaUsers(9);
	let cast: Cast;
	let session: TestSession;

	beforeAll(async () => {
		session = framework.createSession();
		cast = await createCast(session);
	});

	// `k1`, who must stay to propose, with nine ML-DSA-65 keys; six signatures meet it.
	const mldsaSet = () =>
		compositionOf([cast.k1, ...newKeys], 6);

	const actingSets = async () =>
		(
			await session.v1.getAccount(cast.A, 'localnet')
		).signerSets
			.filter((set) => set.kind !== 'unknown' && set.acting)
			.map((set) => set.address);

	test('S1 to k1 and nine ML-DSA-65 keys executes once five of them sign, and the new set acts', async () => {
		const { k2, A } = cast;
		const change = await proposeCastChange(
			session,
			cast,
			mldsaSet(),
		);
		await session.voteAndExecute(
			[k2, ...newKeys.slice(0, 5)],
			change.digest,
		);

		const verified = await session.v1.getProposalByDigest(
			change.digest,
		);
		expect(verified.status).toBe('SUCCESS');
		expect(verified.executedVia).toBe(A);
		expect(await actingSets()).toEqual([
			addressOf(mldsaSet()),
		]);
	});

	test('the ML-DSA-65 set back to S1 executes with ML-DSA-65 signatures, and S1 acts again', async () => {
		const { k2, S1 } = cast;
		const change = await proposeCastChange(
			session,
			cast,
			S1,
			{
				oldSet: addressOf(mldsaSet()),
				known: [S1, mldsaSet()],
			},
		);
		await session.voteAndExecute(
			[...newKeys.slice(0, 5), k2],
			change.digest,
		);

		const verified = await session.v1.getProposalByDigest(
			change.digest,
		);
		expect(verified.status).toBe('SUCCESS');
		expect(verified.executedVia).toBe(
			addressOf(mldsaSet()),
		);
		expect(await actingSets()).toEqual([cast.A]);
	});
});
