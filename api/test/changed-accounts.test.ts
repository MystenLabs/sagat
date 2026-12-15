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
import { SchemaAccountAliasState } from '../src/db/schema';
import { ServedByV1OnlyError } from '../src/errors';
import { createAliasSetLoaders } from '../src/loaders/alias-set.loader';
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

setupSharedTestEnvironment();
setDefaultTimeout(60_000);

let framework: ApiTestFramework;

beforeEach(async () => {
	framework = new ApiTestFramework(await createTestApp());
});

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
		const connections: Record<
			string,
			{ address: string }[]
		> = await (
			await session.request('/addresses/connections')
		).json();
		expect(
			Object.values(connections)
				.flat()
				.map((multisig) => multisig.address),
		).not.toContain(address);
		expect(
			(await session.v1.getAccount(address, 'localnet'))
				.address,
		).toBe(address);
		expect(
			(await session.v1.getProposalByDigest(digest)).status,
		).toBe('PENDING');
	});
});
