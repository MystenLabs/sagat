// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	buildEnable,
	deriveAliasesObjectId,
} from '@mysten/sagat';

import { db } from '../../src/db';
import { SchemaAccountAliasState } from '../../src/db/schema';
import { indexAliases } from '../../src/indexer/aliases';
import {
	indexerHealth,
	type IndexerOptions,
} from '../../src/indexer/indexer';
import { readIndexerState } from '../../src/services/indexer-state.service';
import {
	newUser,
	type ApiTestFramework,
} from '../framework/api-test-framework';
import { aliasStateOf, mirrorOf } from './acting-sets';
import {
	keySigner,
	multisigSigner,
	send,
} from './localnet-transactions';
import { fundAddress, getLocalClient } from './sui-network';

export const KEY = {
	kind: 'alias',
	network: 'localnet',
} as const;

export const until = async (
	what: string,
	check: () => boolean | Promise<boolean>,
	timeoutMs = 30_000,
) => {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline)
			throw new Error(`Timed out: ${what}`);
		await Bun.sleep(25);
	}
};

// The localnet indexer, in this process.
export const startIndexer = (options?: IndexerOptions) => {
	const abort = new AbortController();
	const done = indexAliases('localnet', abort.signal, {
		retryDelayMs: 100,
		...options,
	});
	return {
		stop: () => {
			abort.abort();
			return done;
		},
	};
};

export type TestIndexer = ReturnType<typeof startIndexer>;

export const indexerNow = () =>
	indexerHealth().indexers.alias.localnet;

export const untilState = (state: string) =>
	until(
		`the indexer is ${state}`,
		() => indexerNow().state === state,
	);

// The token and the time covered, as stored.
export const storedState = async () =>
	(await readIndexerState(KEY))!;

// Waits for a frame asked for after `at`, so all that came before it is mirrored.
export const untilCovered = (at = new Date()) =>
	until(`changes are mirrored through ${at}`, async () => {
		const state = await readIndexerState(KEY);
		return (
			!!state?.coveredThrough && state.coveredThrough > at
		);
	});

// Waits until the mirror holds the set the transaction left.
export const untilApplied = async (
	address: string,
	digest: string,
) => {
	const result = await getLocalClient().getTransaction({
		digest,
		include: { effects: true },
	});
	const { effects } =
		result.Transaction ?? result.FailedTransaction;
	const objectId = deriveAliasesObjectId(address);
	const version = Number(
		effects.changedObjects.find(
			(object) => object.objectId === objectId,
		)!.outputVersion,
	);
	await until(`${digest} is applied`, async () => {
		const { state } = await mirrorOf(address);
		return (state?.observedVersion ?? 0) >= version;
	});
};

// Keeps the address's set from being written until `release`.
export const holdAliasState = async (address: string) => {
	const { promise: released, resolve: release } =
		Promise.withResolvers<void>();
	const { promise: held, resolve: hold } =
		Promise.withResolvers<void>();
	const done = db.transaction(async (tx) => {
		await tx
			.select()
			.from(SchemaAccountAliasState)
			.where(aliasStateOf(address, KEY.network))
			.for('update');
		hold();
		await released;
	});
	await Promise.race([held, done]);
	return async () => {
		release();
		await done;
	};
};

// The account's alias events, oldest first, with the transaction each names.
export const aliasEventsOf = async (account: string) =>
	(await mirrorOf(account)).events
		.filter(({ action }) => action.startsWith('alias.'))
		.map(({ action, subject, proof }) => ({
			action,
			subject,
			digest: (proof as { digest: string }).digest,
		}));

// A funded account with the signer that acts for it on the chain.
export const createAccount = async (
	framework: ApiTestFramework,
) => {
	const { session, users, multisig } =
		await framework.createFundedVerifiedMultisig(2, 2);
	return {
		session,
		account: multisig.address,
		signer: multisigSigner(
			'account',
			users.map((user) => user.keypair),
			2,
		),
	};
};

// As `createAccount`, with aliases enabled.
export const createEnabledAccount = async (
	framework: ApiTestFramework,
) => {
	const created = await createAccount(framework);
	return {
		...created,
		enabled: await send(
			created.account,
			created.signer,
			buildEnable,
		),
	};
};

// An address that is no account, with aliases enabled.
export const createStranger = async () => {
	const signer = keySigner('stranger', newUser().keypair);
	await fundAddress(signer.address);
	return {
		address: signer.address,
		signer,
		enabled: await send(
			signer.address,
			signer,
			buildEnable,
		),
	};
};
