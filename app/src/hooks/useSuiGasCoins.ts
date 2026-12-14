// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useDAppKit } from '@mysten/dapp-kit-react';
import { useQuery } from '@tanstack/react-query';

import { useNetwork } from '../contexts/NetworkContext';
import {
	listSuiCoins,
	MAX_GAS_PAYMENT_OBJECTS,
	type SuiGasCoins,
} from '../lib/coins';
import { QueryKeys } from '../lib/queryKeys';

/**
 * The SUI coins one transfer of the gas coin can spend: the node pays
 * with the first MAX_GAS_PAYMENT_OBJECTS coins in the order they are
 * listed here.
 */
export function useSuiGasCoins(
	owner: string,
	{ enabled }: { enabled: boolean },
) {
	const client = useDAppKit().getClient();
	const { network } = useNetwork();

	return useQuery({
		queryKey: [QueryKeys.SuiGasCoins, network, owner],
		queryFn: async (): Promise<SuiGasCoins> => {
			const coins = await listSuiCoins(
				client,
				owner,
				MAX_GAS_PAYMENT_OBJECTS + 1,
			);
			return {
				value: coins
					.slice(0, MAX_GAS_PAYMENT_OBJECTS)
					.reduce(
						(sum, coin) => sum + BigInt(coin.balance),
						0n,
					),
				count: coins.length,
			};
		},
		enabled,
	});
}
