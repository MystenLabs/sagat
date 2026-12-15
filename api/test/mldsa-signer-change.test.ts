// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// A 10-of-10 ML-DSA-65 signer set replaced by ten other ML-DSA-65 signers,
// built with the SDK and executed on the local network without the API.

import {
	buildEnable,
	buildSignerChange,
	checkSignerChange,
	readCompositionNote,
} from '@mysten/sagat';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MLDSA65Keypair } from '@mysten/sui/keypairs/mldsa65';
import {
	Transaction,
	TransactionDataBuilder,
} from '@mysten/sui/transactions';
import {
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';

import { fetchAliasSet } from '../src/utils/aliases';
import {
	execute,
	expectSuccess,
	keySigner,
	multisigSigner,
	run,
} from './setup/localnet-transactions';
import {
	fundAddress,
	getLocalClient,
	isNetworkRunning,
} from './setup/sui-network';

setDefaultTimeout(60_000);

const client = getLocalClient();

const tenKeys = () =>
	Array.from({ length: 10 }, () =>
		MLDSA65Keypair.generate(),
	);

const compositionOf = (keys: MLDSA65Keypair[]) => ({
	threshold: 10,
	members: keys.map((k) => ({
		publicKey: k.getPublicKey().toSuiPublicKey(),
		weight: 1,
	})),
});

// The change of a fresh 10-of-10 account to ten new keys, paid by `sponsor` when given; returns the change the node's copy reads as.
const changeOnChain = async (sponsor?: Ed25519Keypair) => {
	const [oldKeys, newKeys] = [tenKeys(), tenKeys()];
	const account = multisigSigner('old', oldKeys, 10);
	const next = compositionOf(newKeys);

	await fundAddress(account.address);
	expectSuccess(
		await run(account.address, account, buildEnable),
	);

	const [{ chainIdentifier }, { systemState }] =
		await Promise.all([
			client.core.getChainIdentifier(),
			client.core.getCurrentSystemState(),
		]);
	const tx = new Transaction();
	tx.setSender(account.address);
	if (sponsor) tx.setGasOwner(sponsor.toSuiAddress());
	buildSignerChange(tx, {
		account: account.address,
		aliases: [account.address],
		oldSet: account.address,
		newSet: next,
		known: [compositionOf(oldKeys)],
		chain: chainIdentifier,
		epoch: systemState.epoch,
	});
	const bytes = await tx.build({ client });
	const signatures = [await account.sign(bytes)];
	if (sponsor)
		signatures.push(
			await keySigner('sponsor', sponsor).sign(bytes),
		);

	const executed = expectSuccess(
		await execute(bytes, ...signatures),
	);
	const onNode = await client.core.getTransaction({
		digest: executed.digest,
		include: { transaction: true },
	});
	const data = TransactionDataBuilder.restore(
		onNode.$kind === 'Transaction'
			? onNode.Transaction.transaction
			: onNode.FailedTransaction.transaction,
	);
	const note = readCompositionNote(data)!;
	return {
		next,
		gasOwner: data.gasData.owner,
		change: checkSignerChange(data, note.before),
		aliases: (await fetchAliasSet(client, account.address))
			.aliases,
	};
};

describe('a 10-of-10 ML-DSA-65 signer set replaced by ten other ML-DSA-65 signers', () => {
	beforeAll(async () => {
		if (!(await isNetworkRunning()))
			throw new Error(
				'Local Sui network not running. Start with: sh ../e2e/start-localnet.sh 9000 9123',
			);
	});

	test('executes, and the node’s copy checks with the ten new keys as the added set', async () => {
		const { next, change, aliases } = await changeOnChain();

		expect(change.newSet.members).toEqual(next.members);
		expect(aliases).toEqual(change.after);
	});

	test('executes with an Ed25519 sponsor paying the gas, and the node’s copy checks with the ten new keys as the added set', async () => {
		const sponsor = new Ed25519Keypair();
		await fundAddress(sponsor.toSuiAddress());
		const { next, change, aliases, gasOwner } =
			await changeOnChain(sponsor);

		expect(gasOwner).toBe(sponsor.toSuiAddress());
		expect(change.newSet.members).toEqual(next.members);
		expect(aliases).toEqual(change.after);
	});
});
