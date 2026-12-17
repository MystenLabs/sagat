// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { ValidationError } from '../errors';
import { type SuiNetwork } from '../utils/client';
import { optionalEnv, requiredListEnv } from '../utils/env';

const supportedNetworks = requiredListEnv(
	'SUPPORTED_NETWORKS',
	'SUPPORTED_NETWORKS is not set. Please set it to a comma-separated list of supported networks.',
);

export const SUPPORTED_NETWORKS = supportedNetworks.map(
	(network) => {
		if (
			![
				'mainnet',
				'testnet',
				'devnet',
				'localnet',
			].includes(network)
		)
			throw new Error(`Unsupported network: ${network}`);
		return network as SuiNetwork;
	},
);

const DEFAULT_RPC_URLS: Record<SuiNetwork, string> = {
	mainnet: 'https://fullnode.mainnet.sui.io:443',
	testnet: 'https://fullnode.testnet.sui.io:443',
	devnet: 'https://fullnode.devnet.sui.io:443',
	localnet: 'http://127.0.0.1:9000',
};

export const SUI_RPC_URL_testnet =
	optionalEnv('SUI_RPC_URL_testnet') ??
	DEFAULT_RPC_URLS.testnet;
export const SUI_RPC_URL_mainnet =
	optionalEnv('SUI_RPC_URL_mainnet') ??
	DEFAULT_RPC_URLS.mainnet;
export const SUI_RPC_URL_devnet =
	optionalEnv('SUI_RPC_URL_devnet') ??
	DEFAULT_RPC_URLS.devnet;
export const SUI_RPC_URL_localnet =
	optionalEnv('SUI_RPC_URL_localnet') ??
	DEFAULT_RPC_URLS.localnet;

export const SUI_RPC_URL = {
	mainnet: SUI_RPC_URL_mainnet,
	testnet: SUI_RPC_URL_testnet,
	devnet: SUI_RPC_URL_devnet,
	localnet: SUI_RPC_URL_localnet,
};

// Takes a call the node above could not be reached for or did not answer in time.
export const SUI_RPC_FALLBACK_URL: Record<
	SuiNetwork,
	string | undefined
> = {
	mainnet: optionalEnv('SUI_RPC_FALLBACK_URL_mainnet'),
	testnet: optionalEnv('SUI_RPC_FALLBACK_URL_testnet'),
	devnet: optionalEnv('SUI_RPC_FALLBACK_URL_devnet'),
	localnet: optionalEnv('SUI_RPC_FALLBACK_URL_localnet'),
};

// Only the indexer's first fill reads GraphQL.
export const SUI_GRAPHQL_URL: Record<
	SuiNetwork,
	string | undefined
> = {
	mainnet:
		optionalEnv('SUI_GRAPHQL_URL_mainnet') ??
		'https://graphql.mainnet.sui.io/graphql',
	testnet:
		optionalEnv('SUI_GRAPHQL_URL_testnet') ??
		'https://graphql.testnet.sui.io/graphql',
	devnet: optionalEnv('SUI_GRAPHQL_URL_devnet'),
	localnet: optionalEnv('SUI_GRAPHQL_URL_localnet'),
};

export const validateNetwork = (network: string) => {
	if (!SUPPORTED_NETWORKS.includes(network as SuiNetwork))
		throw new ValidationError(
			`Unsupported network: ${network}. Only ${SUPPORTED_NETWORKS.join(', ')} are supported.`,
		);
	return network as SuiNetwork;
};
