// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useDAppKit } from '@mysten/dapp-kit-react';
import { RpcError } from '@mysten/sui/grpc';
import { Transaction } from '@mysten/sui/transactions';
import { useMutation } from '@tanstack/react-query';

import {
	aliasCallsIn,
	ALLOW_ALIAS_CALLS,
} from '@/lib/proposalUtils';
import { MutationKeys } from '@/lib/queryKeys';
import type { SimulatedTransaction } from '@/lib/transaction-preview';

/**
 * The simulation ran and the transaction failed; the message says why,
 * and `transaction` is the failed run's payload (digest, epoch, gas,
 * effects).
 */
export class SimulationFailedError extends Error {
	constructor(
		message: string,
		readonly transaction: SimulatedTransaction,
	) {
		super(message);
		this.name = 'SimulationFailedError';
	}
}

// The codes a node refuses the transaction itself with, such as for an
// input object that doesn't exist.
const REFUSED_CODES = [
	'INVALID_ARGUMENT',
	'FAILED_PRECONDITION',
	'NOT_FOUND',
	'OUT_OF_RANGE',
];

// The node refuses an expired transaction with INTERNAL, the code a failing
// node also answers with, so this one is told by the node's message.
const EXPIRED_MESSAGE = 'Transaction Expired';

/** Whether the node refused the transaction because it has expired. */
export function refusedAsExpired(error: unknown): boolean {
	return (
		error instanceof RpcError &&
		error.message === EXPIRED_MESSAGE
	);
}

/** Whether the node refused the transaction before running it. */
export function refusedByNode(error: unknown): boolean {
	return (
		(error instanceof RpcError &&
			REFUSED_CODES.includes(error.code)) ||
		refusedAsExpired(error)
	);
}

/**
 * Whether a failed dry run couldn't be run at all (offline, a timeout, a
 * 5xx), where trying again may help. False when the error is a verdict
 * on the transaction: it ran and failed, or the node refused it.
 */
export function couldNotSimulate(error: unknown): boolean {
	return !(
		error instanceof SimulationFailedError ||
		refusedByNode(error)
	);
}

export function useDryRun() {
	const client = useDAppKit().getClient();

	return useMutation({
		mutationKey: [MutationKeys.DryRun],
		meta: { expected: (error) => !couldNotSimulate(error) },
		mutationFn: async (transactionData: string) => {
			const tx = Transaction.from(transactionData);

			const result = await client.simulateTransaction({
				transaction: await tx.build({
					client,
					// Callers show the alias warning for these calls, or checked
					// the signer change. Calls only the resolver would reveal
					// (a named package) stay refused.
					...(aliasCallsIn(transactionData).length > 0 &&
						ALLOW_ALIAS_CALLS),
				}),
				include: {
					effects: true,
					balanceChanges: true,
					events: true,
					transaction: true,
					bcs: true,
					objectTypes: true,
				},
			});

			if (result.FailedTransaction) {
				throw new SimulationFailedError(
					result.FailedTransaction.effects.status.error
						?.message ?? '',
					result.FailedTransaction,
				);
			}

			return result;
		},
		retry: false,
	});
}
