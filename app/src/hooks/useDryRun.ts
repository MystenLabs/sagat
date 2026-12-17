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
 * `transaction` is the failed run's payload (digest, epoch, gas,
 * effects) and `bytes` the transaction it ran (see `simulatedBytes`).
 */
export class SimulationFailedError extends Error {
	constructor(
		message: string,
		readonly transaction: SimulatedTransaction,
		readonly bytes: Uint8Array,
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

/** The node had to choose a gas payment that the bytes must already name. */
export class SimulationNeedsGasError extends Error {
	constructor() {
		super(content.common.simulationNeedsGas);
		this.name = 'SimulationNeedsGasError';
	}
}

/**
 * Whether the input, bytes or JSON, may take the node's gas payment when
 * the dry run allows it: its payment is unset or empty, or it isn't fully
 * resolved.
 */
export function mayTakeNodeGasPayment(
	transactionData: string,
): boolean {
	const tx = Transaction.from(transactionData);
	return (
		!tx.isFullyResolved() ||
		!tx.getData().gasData.payment?.length
	);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return (
		a.length === b.length &&
		a.every((byte, i) => byte === b[i])
	);
}

/**
 * The built bytes the node simulated, with its gas payment when it may
 * fill an empty one; 'needsGas' when it filled one it may not; null when
 * it answered for other bytes or sent none.
 */
export function simulatedBytes(
	built: Uint8Array,
	answer: Uint8Array | undefined,
	{ nodeGasPayment }: { nodeGasPayment: boolean },
): Uint8Array | 'needsGas' | null {
	if (!answer) return null;
	if (sameBytes(answer, built)) return built;
	try {
		const transaction =
			TransactionDataBuilder.fromBytes(built);
		if (transaction.gasData.payment?.length !== 0)
			return null;
		const answered =
			TransactionDataBuilder.fromBytes(answer);
		if (!sameBytes(answered.build(), answer)) return null;
		const payment = answered.gasData.payment;
		answered.gasData.payment = [];
		if (!sameBytes(answered.build(), built)) return null;
		if (!nodeGasPayment) return 'needsGas';
		transaction.gasData.payment = payment;
		return transaction.build();
	} catch {
		return null;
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
 * 5xx), where trying again may help. False when retrying won't help: it
 * ran and failed, the node refused it, needed to choose its gas, or
 * answered for other bytes.
 */
export function couldNotSimulate(error: unknown): boolean {
	return !(
		error instanceof SimulationFailedError ||
		error instanceof SimulationMismatchError ||
		error instanceof SimulationNeedsGasError ||
		refusedByNode(error)
	);
}

/** Whether a dry run's error stays out of error reports. */
export function expectedDryRunError(
	error: unknown,
): boolean {
	return (
		!couldNotSimulate(error) &&
		!(error instanceof SimulationMismatchError)
	);
}

/**
 * `nodeGasPayment`: the bytes built may take the gas payment the node
 * chose for an empty one; otherwise they must stay byte for byte.
 */
export function useDryRun({
	nodeGasPayment = false,
}: { nodeGasPayment?: boolean } = {}) {
	const client = useDAppKit().getClient();

	return useMutation({
		mutationKey: [MutationKeys.DryRun],
		meta: { expected: expectedDryRunError },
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

			const simulated = simulatedBytes(
				bytes,
				(result.Transaction ?? result.FailedTransaction)
					.bcs,
				{ nodeGasPayment },
			);
			if (simulated === 'needsGas')
				throw new SimulationNeedsGasError();
			if (!simulated) throw new SimulationMismatchError();

			if (result.FailedTransaction) {
				throw new SimulationFailedError(
					result.FailedTransaction.effects.status.error
						?.message ?? '',
					result.FailedTransaction,
					simulated,
				);
			}

			return { ...result, bytes: simulated };
		},
		retry: false,
	});
}
