// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { buildAdd } from '@mysten/sagat';
import { Transaction } from '@mysten/sui/transactions';
import { toBase64 } from '@mysten/sui/utils';
import { expect, test } from 'vitest';

import {
	aliasCallsIn,
	ALLOW_ALIAS_CALLS,
	walletJsonAllowingAliasCalls,
} from '../src/lib/proposalUtils';
import { newClient } from '../src/lib/sui-client';
import { aliasAdd, transfer } from './transactions';

const client = newClient('localnet');
const REFUSED = /restricted Move calls/;

test('the app’s client refuses to build or serialize alias calls, which is what dapp-kit hands the wallet', async () => {
	const bytes = await aliasAdd();
	await expect(
		Transaction.from(bytes).build({ client }),
	).rejects.toThrow(REFUSED);
	await expect(
		Transaction.from(bytes).toJSON({ client }),
	).rejects.toThrow(REFUSED);
	await expect(
		Transaction.from(await transfer()).build({ client }),
	).resolves.toBeTruthy();
});

test('the refusal is lifted only where asked, keeping the bytes', async () => {
	const bytes = await aliasAdd();
	expect(
		toBase64(
			await Transaction.from(bytes).build({
				client,
				...ALLOW_ALIAS_CALLS,
			}),
		),
	).toBe(bytes);

	const json = await walletJsonAllowingAliasCalls(bytes);
	expect(
		toBase64(
			await Transaction.from(json).build(ALLOW_ALIAS_CALLS),
		),
	).toBe(bytes);
});

test('alias calls are found in unresolved JSON, before it has bytes', async () => {
	const tx = new Transaction();
	tx.setSender('0x1');
	buildAdd(tx, { account: '0x1', alias: '0x5' });
	expect(
		aliasCallsIn(await tx.toJSON(ALLOW_ALIAS_CALLS)),
	).toMatchObject([{ function: 'add' }]);
});
