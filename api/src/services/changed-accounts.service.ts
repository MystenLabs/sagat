// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// The legacy routes describe one composition with no network, so they refuse an account whose signers changed on any network.
// They also refuse an account with an ML-DSA-65 signer, a key the legacy frontend cannot read.

import { SUPPORTED_NETWORKS } from '../db/env';
import { ServedByV1OnlyError } from '../errors';
import {
	aliasSetLoaders,
	type AliasSetLoaders,
} from '../loaders/alias-set.loader';
import { type SuiNetwork } from '../utils/client';
import { isAccount } from './accounts.service';
import {
	refreshStaleAliases,
	requireFreshAliases,
	waitForAliasReads,
} from './aliases.service';
import {
	accountsWithMldsaSigners,
	changedAccounts,
} from './signers.service';

type ChangedAccountOptions = {
	networks?: SuiNetwork[];
	loaders?: AliasSetLoaders;
};

// A failed read, or one still out after the wait, keeps the mirror as it is.
const refreshedChangedAccounts = async (
	accounts: string[],
	networks: SuiNetwork[],
	loaders: AliasSetLoaders,
) => {
	await waitForAliasReads(
		Promise.all(
			networks.map((network) =>
				refreshStaleAliases(accounts, network, loaders),
			),
		),
	);
	return await changedAccounts(accounts, networks);
};

// The accounts the legacy routes leave out: changed, or with an ML-DSA-65 signer.
export const listChangedAccounts = async (
	accountAddresses: string[],
	{
		networks = SUPPORTED_NETWORKS,
		loaders = aliasSetLoaders,
	}: ChangedAccountOptions = {},
): Promise<Set<string>> => {
	const accounts = [...new Set(accountAddresses)];
	if (accounts.length === 0) return new Set();
	const [changed, mldsa] = await Promise.all([
		refreshedChangedAccounts(accounts, networks, loaders),
		accountsWithMldsaSigners(accounts),
	]);
	return new Set([...changed, ...mldsa]);
};

// A write needs a fresh alias state on every network, or fails with a 503.
export const refuseChangedAccount = async (
	accountAddress: string,
	use: 'read' | 'write',
	{
		networks = SUPPORTED_NETWORKS,
		loaders = aliasSetLoaders,
	}: ChangedAccountOptions = {},
) => {
	const mldsa = await accountsWithMldsaSigners([
		accountAddress,
	]);
	if (mldsa.size > 0)
		throw new ServedByV1OnlyError(
			'An account with an ML-DSA-65 signer',
		);
	if (use === 'write')
		await Promise.all(
			networks.map((network) =>
				requireFreshAliases(
					accountAddress,
					network,
					loaders,
				),
			),
		);
	const changed =
		use === 'write'
			? await changedAccounts([accountAddress], networks)
			: await refreshedChangedAccounts(
					[accountAddress],
					networks,
					loaders,
				);
	if (changed.size > 0)
		throw new ServedByV1OnlyError(
			'An account whose signers changed',
		);
};

// For an address from the request: one that is no account is left to the route.
export const refuseIfChangedAccount = async (
	address: string,
	use: 'read' | 'write',
	options?: ChangedAccountOptions,
) => {
	if (await isAccount(address))
		await refuseChangedAccount(address, use, options);
};
