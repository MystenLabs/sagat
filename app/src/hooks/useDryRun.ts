// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useDAppKit } from '@mysten/dapp-kit-react';
import { RpcError } from '@mysten/sui/grpc';
import {
	Transaction,
	TransactionDataBuilder,
} from '@mysten/sui/transactions';
import { useMutation } from '@tanstack/react-query';

import { content } from '@/content';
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

/** The node's answer is for other bytes than the ones built and sent. */
export class SimulationMismatchError extends Error {
	constructor() {
		super(content.common.simulationMismatch);
		this.name = 'SimulationMismatchError';
	}
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return (
		a.length === b.length &&
		a.every((byte, i) => byte === b[i])
	);
}

/**
 * Whether the simulated payload is the transaction of these bytes. Bytes
 * with an empty gas payment may come back with the gas the node selected,
 * and nothing else changed.
 */
function simulatedFor(
	transaction: SimulatedTransaction,
	bytes: Uint8Array,
): boolean {
	const simulated = transaction.bcs;
	if (!simulated) return false;
	if (sameBytes(simulated, bytes)) return true;
	if (
		TransactionDataBuilder.fromBytes(bytes).gasData.payment
			?.length !== 0
	) {
		return false;
	}
	try {
		const answered =
			TransactionDataBuilder.fromBytes(simulated);
		answered.gasData.payment = [];
		return sameBytes(answered.build(), bytes);
	} catch {
		return false;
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
		error instanceof SimulationMismatchError ||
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

			const bytes = await tx.build({
				client,
				// Callers show the alias warning for these calls, or checked
				// the signer change. Calls only the resolver would reveal
				// (a named package) stay refused.
				...(aliasCallsIn(transactionData).length > 0 &&
					ALLOW_ALIAS_CALLS),
			});

			const result = await client.simulateTransaction({
				transaction: bytes,
				include: {
					effects: true,
					balanceChanges: true,
					events: true,
					transaction: true,
					bcs: true,
					objectTypes: true,
				},
			});

			// The node must answer for the bytes built here.
			const simulated =
				result.Transaction ?? result.FailedTransaction;
			if (!simulatedFor(simulated, bytes)) {
				throw new SimulationMismatchError();
			}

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
