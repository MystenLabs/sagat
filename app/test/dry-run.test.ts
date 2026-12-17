// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Transaction } from '@mysten/sui/transactions';
import {
	normalizeSuiAddress,
	toBase58,
} from '@mysten/sui/utils';
import { describe, expect, test } from 'vitest';

import { simulatedBytes } from '../src/hooks/useDryRun';

const coin = (id: string) => ({
	objectId: normalizeSuiAddress(id),
	version: '1',
	digest: toBase58(new Uint8Array(32).fill(1)),
});

// A transfer's bytes with the given gas payment and budget.
function transfer(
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
	return tx.build();
}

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
