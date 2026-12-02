// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Kept free of React, so plain modules (and the e2e suite) can use them.

export type SuiNetwork =
	'mainnet' | 'testnet' | 'devnet' | 'localnet';

/** Each network's public fullnode. */
export const FULLNODE_URLS: Record<SuiNetwork, string> = {
	mainnet: 'https://fullnode.mainnet.sui.io:443',
	testnet: 'https://fullnode.testnet.sui.io:443',
	devnet: 'https://fullnode.devnet.sui.io:443',
	localnet: 'http://127.0.0.1:9000',
};

/** The network's name in copy: "Mainnet", "Testnet". */
export function networkLabel(network: SuiNetwork) {
	return network.charAt(0).toUpperCase() + network.slice(1);
}
