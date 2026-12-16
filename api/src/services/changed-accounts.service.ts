// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// The legacy routes describe one composition with no network, so they refuse an account whose signers changed on any network.
// They also refuse an account with an ML-DSA-65 signer, a key the legacy frontend cannot read.

import { SIGNATURE_SCHEME_TO_FLAG } from '@mysten/sui/cryptography';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { type AnyPgColumn } from 'drizzle-orm/pg-core';

import { db } from '../db';
import { SUPPORTED_NETWORKS } from '../db/env';
import {
	SchemaProposals,
	SchemaProposalSignatures,
	SchemaSignerSetMembers,
} from '../db/schema';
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
import { signerChangeIn } from './signer-changes.service';
import { changedAccounts } from './signers.service';

// A stored key is base64 and starts with its flag byte.
const isMldsaKey = (publicKey: AnyPgColumn) =>
	sql`get_byte(decode(${publicKey}, 'base64'), 0) = ${SIGNATURE_SCHEME_TO_FLAG.MLDSA65}`;

// The accounts with an ML-DSA-65 key in their original set, or on a signature of a proposal that is no signer change.
const accountsWithMldsaSigners = async (
	accountAddresses: string[],
): Promise<Set<string>> => {
	const members = await db
		.selectDistinct({
			account: SchemaSignerSetMembers.signerSetAddress,
		})
		.from(SchemaSignerSetMembers)
		.where(
			and(
				inArray(
					SchemaSignerSetMembers.signerSetAddress,
					accountAddresses,
				),
				isMldsaKey(SchemaSignerSetMembers.publicKey),
			),
		);
	const found = new Set(members.map((row) => row.account));
	const others = accountAddresses.filter(
		(account) => !found.has(account),
	);
	if (others.length === 0) return found;
	const signed = await db
		.selectDistinct({
			account: SchemaProposals.accountAddress,
			transactionBytes: SchemaProposals.transactionBytes,
		})
		.from(SchemaProposals)
		.innerJoin(
			SchemaProposalSignatures,
			eq(
				SchemaProposalSignatures.proposalId,
				SchemaProposals.id,
			),
		)
		.where(
			and(
				inArray(SchemaProposals.accountAddress, others),
				isMldsaKey(SchemaProposalSignatures.publicKey),
			),
		);
	// The legacy routes never serve a signer change.
	for (const { account, transactionBytes } of signed)
		if (
			!found.has(account) &&
			signerChangeIn(transactionBytes) === null
		)
			found.add(account);
	return found;
};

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
