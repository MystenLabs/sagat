// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { SuiGrpcClient } from '@mysten/sui/grpc';

import { FULLNODE_URLS, type SuiNetwork } from './network';

export const newClient = (network: SuiNetwork) => {
	return new SuiGrpcClient({
		network,
		baseUrl:
			(network === 'localnet' &&
				import.meta.env.VITE_LOCALNET_RPC_URL) ||
			FULLNODE_URLS[network],
		// Signer changes call `0x2::address_alias`, which the SDK refuses by default.
		restrictedMoveCalls: [],
	});
};
