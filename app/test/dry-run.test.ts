// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Transaction } from '@mysten/sui/transactions';
import {
	normalizeSuiAddress,
	toBase58,
	toBase64,
} from '@mysten/sui/utils';
import { describe, expect, test } from 'vitest';

import {
	mayTakeNodeGasPayment,
	simulatedBytes,
} from '../src/hooks/useDryRun';

const coin = (id: string) => ({
	objectId: normalizeSuiAddress(id),
	version: '1',
	digest: toBase58(new Uint8Array(32).fill(1)),
});

// A fully resolved transfer with the given gas payment and budget.
function transferTransaction(
	payment: ReturnType<typeof coin>[],
	budget = 10_000_000,
) {
	const tx = new Transaction();
	tx.setSender('0x1');
	tx.setGasPrice(1000);
	tx.setGasBudget(budget);
	tx.setGasPayment(payment);
	tx.setExpiration({ Epoch: 1 });
	tx.transferObjects([tx.gas], tx.pure.address('0x3'));
	return tx;
}

// A transfer's bytes with the given gas payment and budget.
function transfer(
	payment: ReturnType<typeof coin>[],
	budget = 10_000_000,
) {
	return transferTransaction(payment, budget).build();
}

test('only input with no gas payment, or not fully resolved, may take the node’s', async () => {
	const unresolved = new Transaction();
	unresolved.transferObjects(
		[unresolved.gas],
		unresolved.pure.address('0x3'),
	);

	expect(
		mayTakeNodeGasPayment(await unresolved.toJSON()),
	).toBe(true);
	expect(
		mayTakeNodeGasPayment(
			await transferTransaction([]).toJSON(),
		),
	).toBe(true);
	expect(
		mayTakeNodeGasPayment(
			await transferTransaction([coin('0x5')]).toJSON(),
		),
	).toBe(false);
	expect(
		mayTakeNodeGasPayment(toBase64(await transfer([]))),
	).toBe(true);
	expect(
		mayTakeNodeGasPayment(
			toBase64(await transfer([coin('0x5')])),
		),
	).toBe(false);
});

describe('simulatedBytes', () => {
	test('an answer identical to the built bytes passes', async () => {
		const built = await transfer([]);

		expect(
			simulatedBytes(built, built.slice(), {
				nodeGasPayment: false,
			}),
		).toEqual(built);
	});

	test('the node’s gas payment passes only for input that needed resolution', async () => {
		const built = await transfer([]);
		const answer = await transfer([coin('0x5')]);

		expect(
			simulatedBytes(built, answer, {
				nodeGasPayment: true,
			}),
		).toEqual(answer);
		expect(
			simulatedBytes(built, answer, {
				nodeGasPayment: false,
			}),
		).toBe('needsGas');
	});

	test('the node’s gas payment on input that must name one needs gas, unless anything else changed', async () => {
		const built = await transfer([]);

		expect(
			simulatedBytes(built, await transfer([coin('0x5')]), {
				nodeGasPayment: false,
			}),
		).toBe('needsGas');
		expect(
			simulatedBytes(
				built,
				await transfer([coin('0x5')], 20_000_000),
				{ nodeGasPayment: false },
			),
		).toBeNull();
	});

	test('a gas payment with any other field changed fails', async () => {
		const built = await transfer([]);
		const answer = await transfer(
			[coin('0x5')],
			20_000_000,
		);

		expect(
			simulatedBytes(built, answer, {
				nodeGasPayment: true,
			}),
		).toBeNull();
	});

	test('another gas payment fails when the built bytes set one', async () => {
		const built = await transfer([coin('0x5')]);
		const answer = await transfer([coin('0x6')]);

		expect(
			simulatedBytes(built, answer, {
				nodeGasPayment: true,
			}),
		).toBeNull();
	});

	test('trailing bytes after a valid answer fail', async () => {
		const built = await transfer([]);
		const answer = await transfer([coin('0x5')]);

		expect(
			simulatedBytes(
				built,
				new Uint8Array([...answer, 0]),
				{ nodeGasPayment: true },
			),
		).toBeNull();
	});
});
