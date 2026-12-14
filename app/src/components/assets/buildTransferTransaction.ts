// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { ClientWithCoreApi } from '@mysten/sui/client';
import {
	coinWithBalance,
	Transaction,
} from '@mysten/sui/transactions';
import { toBase64 } from '@mysten/sui/utils';

import { content } from '../../content';
import { isSuiCoinType } from '../../lib/coins';

export interface BuildTransferTransactionParams {
	sender: string;
	recipient: string;
	coinType: string;
	/** On-chain integer amount (already scaled by decimals). */
	amount: bigint;
	transferAllSui?: boolean;
	client: ClientWithCoreApi;
}

/**
 * Build and serialize a transfer from sender to recipient's address
 * balance.
 */
export async function buildTransferTransaction({
	sender,
	recipient,
	coinType,
	amount,
	transferAllSui = false,
	client,
}: BuildTransferTransactionParams): Promise<string> {
	if (amount <= 0n) {
		throw new Error(
			content.assets.transferErrors.amountNotPositive,
		);
	}

	const tx = new Transaction();
	tx.setSender(sender);

	if (transferAllSui && !isSuiCoinType(coinType)) {
		throw new Error(
			content.assets.transferErrors.maxOnlySui,
		);
	}

	const coin = transferAllSui
		? tx.gas
		: coinWithBalance({
				type: coinType,
				balance: amount,
				useGasCoin: isSuiCoinType(coinType),
			});
	tx.moveCall({
		target: '0x2::coin::send_funds',
		typeArguments: [coinType],
		arguments: [coin, tx.pure.address(recipient)],
	});

	return toBase64(await tx.build({ client }));
}
