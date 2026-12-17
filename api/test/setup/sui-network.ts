// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { Keypair } from '@mysten/sui/cryptography';
import {
	getFaucetHost,
	requestSuiFromFaucetV2,
} from '@mysten/sui/faucet';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import type { Transaction } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';

export const LOCALNET_RPC_URL =
	process.env.E2E_SUI_RPC_URL ?? 'http://127.0.0.1:9000';

export function getLocalClient(): SuiGrpcClient {
	return new SuiGrpcClient({
		network: 'localnet',
		baseUrl: LOCALNET_RPC_URL,
		restrictedMoveCalls: [],
	});
}

// Options for `waitForTransaction` on localnet. A long-running `sui start`
// fullnode serves only a few seconds of checkpoints over gRPC, and the default
// poll schedule can step past them, so poll every 100ms and allow 30s.
export const LOCALNET_WAIT = {
	pollSchedule: [0, 100],
	timeout: 30_000,
};

export async function isNetworkRunning(): Promise<boolean> {
	try {
		await getLocalClient().getReferenceGasPrice();
		return true;
	} catch {
		return false;
	}
}

// Funds an address from the local faucet.
export async function fundAddress(address: string) {
	await requestSuiFromFaucetV2({
		host:
			process.env.E2E_SUI_FAUCET_URL ??
			getFaucetHost('localnet'),
		recipient: normalizeSuiAddress(address),
	});
}

// Signs and executes `tx`, and waits for the node to index it.
export async function executeTransaction(
	signer: Keypair,
	tx: Transaction,
) {
	const client = getLocalClient();
	const result = await signer.signAndExecuteTransaction({
		transaction: tx,
		client,
	});
	if (result.$kind !== 'Transaction')
		throw new Error('Transaction failed to execute.');
	await client.waitForTransaction({
		digest: result.Transaction.digest,
		...LOCALNET_WAIT,
	});
}
