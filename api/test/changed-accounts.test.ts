// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// The legacy routes refuse an account whose signers changed on any supported network, or with an ML-DSA-65 signer.

import { buildAdd, buildEnable } from '@mysten/sagat';
import {
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';
import { eq } from 'drizzle-orm';

import { db } from '../src/db';
import {
	SchemaAccountAliasState,
	SchemaProposalSignatures,
} from '../src/db/schema';
import { ServedByV1OnlyError } from '../src/errors';
import { createAliasSetLoaders } from '../src/loaders/alias-set.loader';
import { registerPublicKeyStrings } from '../src/services/addresses.service';
import {
	listChangedAccounts,
	refuseChangedAccount,
} from '../src/services/changed-accounts.service';
import {
	ApiTestFramework,
	buildTransfer,
	errorOf,
	newMldsaUser,
	newUser,
	signedBy,
	type TestSession,
} from './framework/api-test-framework';
import {
	ageAliasState,
	SERVED_BY_V1,
	setAliases,
} from './setup/acting-sets';
import { serving } from './setup/alias-reader';
import {
	expectSuccess,
	multisigSigner,
	run,
} from './setup/localnet-transactions';
import {
	createTestApp,
	setupSharedTestEnvironment,
} from './setup/shared-test-setup';
import {
	compositionOf,
	createCast,
	proposeCastChange,
} from './setup/signer-changes';

setupSharedTestEnvironment();
setDefaultTimeout(60_000);

let framework: ApiTestFramework;

beforeEach(async () => {
	framework = new ApiTestFramework(await createTestApp());
});

// The addresses of the session's multisigs on the legacy connections list.
const legacyConnections = async (session: TestSession) => {
	const connections: Record<string, { address: string }[]> =
		await (
			await session.request('/addresses/connections')
		).json();
	return Object.values(connections)
		.flat()
		.map((multisig) => multisig.address);
};

describe('changed accounts', () => {
	test('an account changed on one network is refused on all, and only when that network is checked', async () => {
		const { multisig } =
			await framework.createVerifiedMultisig(2, 1);
		const account = multisig.address;
		// Fresh on testnet, so no testnet node is read.
		await setAliases(account, 'testnet', [
			account,
			newUser().address,
		]);

		await expect(
			refuseChangedAccount(account, 'write', {
				networks: ['localnet', 'testnet'],
			}),
		).rejects.toBeInstanceOf(ServedByV1OnlyError);
		await refuseChangedAccount(account, 'write', {
			networks: ['localnet'],
		});
	});

	test('a listing answers from the mirror when one network’s read does not come back', async () => {
		const { multisig } =
			await framework.createVerifiedMultisig(2, 1);
		const account = multisig.address;
		await setAliases(account, 'testnet', [
			account,
			newUser().address,
		]);
		await ageAliasState(account, 'testnet');
		const hanging = serving(() => new Promise(() => {}));
		const chain = createAliasSetLoaders();

		expect(
			await listChangedAccounts([account], {
				networks: ['localnet', 'testnet'],
				loaders: (network) =>
					network === 'testnet'
						? hanging.loaders(network)
						: chain(network),
			}),
		).toEqual(new Set([account]));
		expect(hanging.calls()).toBe(1);
	});

	test('refuses an account whose stale alias state refreshes to a changed alias set, but not one that only enabled signer changes', async () => {
		const { session, users, multisig } =
			await framework.createFundedVerifiedMultisig(2, 2);
		const account = multisig.address;
		const signer = multisigSigner(
			'A',
			users.map((user) => user.keypair),
			2,
		);
		const read = async () =>
			errorOf(
				await session.request(`/multisig/${account}`),
			);
		const stateExists = async () =>
			(
				await db
					.select({
						exists: SchemaAccountAliasState.exists,
					})
					.from(SchemaAccountAliasState)
					.where(
						eq(
							SchemaAccountAliasState.accountAddress,
							account,
						),
					)
			)[0].exists;
		expect((await read()).status).toBe(200);

		expectSuccess(await run(account, signer, buildEnable));
		await ageAliasState(account, 'localnet');
		expect((await read()).status).toBe(200);
		expect(await stateExists()).toBe(true);
		const transactionBytes = await buildTransfer(account);
		const created = await session.post('/proposals', {
			multisigAddress: account,
			network: 'localnet',
			transactionBytes,
			signature: await signedBy(
				users[0]!,
				transactionBytes,
			),
		});
		expect(created.status).toBe(201);

		expectSuccess(
			await run(account, signer, (tx) =>
				buildAdd(tx, { account, alias: newUser().address }),
			),
		);
		await ageAliasState(account, 'localnet');
		expect(await read()).toEqual(SERVED_BY_V1);
	});

	test('refuses an account with an ML-DSA-65 signer on the legacy routes, and serves it on /v1', async () => {
		const ed = newUser();
		const mldsa = newMldsaUser();
		const session = await framework.connectedSession(
			ed,
			mldsa,
		);
		const { address } = await session.createMultisig(
			[ed, mldsa],
			2,
			{ fund: true },
		);
		await session.acceptMultisig(mldsa, address);
		const { digest } = await session.proposeTransfer(
			ed,
			address,
		);
		const refused = {
			status: 409,
			body: {
				error:
					'An account with an ML-DSA-65 signer is served by the /v1 routes only.',
			},
		};

		expect(
			await errorOf(
				await session.request(`/multisig/${address}`),
			),
		).toEqual(refused);
		expect(
			await errorOf(
				await session.request(
					`/proposals/digest/${digest}`,
				),
			),
		).toEqual(refused);
		expect(await legacyConnections(session)).not.toContain(
			address,
		);
		expect(
			(await session.v1.getAccount(address, 'localnet'))
				.address,
		).toBe(address);
		expect(
			(await session.v1.getProposalByDigest(digest)).status,
		).toBe('PENDING');
	});

	test('serves an Ed25519 account on the legacy routes while a signer change that adds an ML-DSA-65 key is pending', async () => {
		const session = framework.createSession();
		const cast = await createCast(session);
		const mldsa = newMldsaUser();
		const change = await proposeCastChange(
			session,
			cast,
			compositionOf([cast.k1, cast.k2, mldsa], 2),
		);
		await session.voteOnProposal(
			mldsa,
			change.digest,
			change.transactionBytes,
		);

		expect(
			(await session.request(`/multisig/${cast.A}`)).status,
		).toBe(200);
		expect(await legacyConnections(session)).toContain(
			cast.A,
		);
	});

	// Such a signature comes from a set that acted before the pod went back to its original one.
	test('refuses an Ed25519 account on the legacy routes once a proposal carries an ML-DSA-65 signature', async () => {
		const { session, users, multisig } =
			await framework.createFundedVerifiedMultisig(2, 2);
		const proposal = await session.proposeTransfer(
			users[0],
			multisig.address,
		);
		const mldsa = newMldsaUser();
		await registerPublicKeyStrings([mldsa.publicKey]);
		await db.insert(SchemaProposalSignatures).values({
			proposalId: proposal.id,
			publicKey: mldsa.publicKey,
			signature: await signedBy(
				mldsa,
				proposal.transactionBytes,
			),
		});

		expect(
			(
				await session.request(
					`/multisig/${multisig.address}`,
				)
			).status,
		).toBe(409);
	});
});
