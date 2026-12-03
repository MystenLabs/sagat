// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	deriveAliasesObjectId,
	type AliasSet,
} from '@mysten/sagat';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../db';
import {
	ProposalStatus,
	SchemaAccountAliases,
	SchemaAccountAliasState,
	SchemaProposals,
	SchemaProposalSignatures,
	type AccountAliasState,
} from '../db/schema';
import {
	lockAccount,
	type DatabaseTransaction,
} from '../db/transaction';
import {
	AliasStateUnavailableError,
	isLockTimeout,
	toError,
} from '../errors';
import {
	aliasSetLoaders,
	type AliasSetLoaders,
} from '../loaders/alias-set.loader';
import {
	aliasStaleRefreshes,
	aliasStateUnavailable,
} from '../metrics';
import { type SuiNetwork } from '../utils/client';
import { chunk } from '../utils/collections';
import {
	recordAccountEvent,
	SYSTEM_ACTOR,
} from './account-events.service';
import { readIndexerState } from './indexer-state.service';
import { acceptAddedKey } from './invitations.service';
import {
	findAliasProposals,
	lookUpOnChainOutcome,
	recordOnChainOutcome,
	type Settlement,
} from './onchain-outcomes.service';
import { signerChangeIn } from './signer-changes.service';
import { mirroredAliasSet } from './signers.service';

export const ALIAS_STATE_MAX_AGE_MS = 60_000;
// Each changed account writes in its own transaction.
const WRITE_GROUP_SIZE = 8;
// Node lookups of one account's alias proposals at once.
const LOOKUP_GROUP_SIZE = 8;

type Mirrored = { exists: boolean; version: string | null };

export type AliasRefreshResult = {
	accountAddress: string;
} & (
	| ({ outcome: 'unchanged' | 'kept' } & Mirrored)
	| ({
			outcome: 'updated';
			added: string[];
			removed: string[];
	  } & (
			| { exists: true; version: string; digest: string }
			| { exists: false; version: null; digest: null }
	  ))
	| { outcome: 'failed'; error: Error }
);

export type StaleAliasRefreshResult =
	| AliasRefreshResult
	| ({
			accountAddress: string;
			outcome: 'fresh';
	  } & Mirrored);

type StateRow = Pick<
	AccountAliasState,
	| 'accountAddress'
	| 'exists'
	| 'observedVersion'
	| 'observedAt'
>;

const mirrored = (row: StateRow): Mirrored => ({
	exists: row.exists,
	version:
		row.observedVersion === null
			? null
			: String(row.observedVersion),
});

const sameAs = (row: StateRow, read: AliasSet) =>
	row.exists === read.exists &&
	(row.observedVersion === null
		? read.version === null
		: read.version !== null &&
			BigInt(row.observedVersion) === BigInt(read.version));

// The object cannot be deleted, so a read behind the mirror is a lagging node.
const isBehind = (row: StateRow, read: AliasSet) =>
	row.exists &&
	(!read.exists ||
		(row.observedVersion !== null &&
			BigInt(read.version) < BigInt(row.observedVersion)));

// A time in the future never counts.
const isWithinMaxAge = (at: Date, now = Date.now()) =>
	at.getTime() <= now &&
	now - at.getTime() <= ALIAS_STATE_MAX_AGE_MS;

export const needsRefresh = (
	row: Pick<StateRow, 'observedAt'> | undefined,
	now = Date.now(),
) => !row || !isWithinMaxAge(row.observedAt, now);

const stateOf = (account: string, network: SuiNetwork) =>
	and(
		eq(SchemaAccountAliasState.accountAddress, account),
		eq(SchemaAccountAliasState.network, network),
	);

const readStateRows = async (
	accounts: string[],
	network: SuiNetwork,
): Promise<Map<string, StateRow>> => {
	const rows = await db
		.select({
			accountAddress:
				SchemaAccountAliasState.accountAddress,
			exists: SchemaAccountAliasState.exists,
			observedVersion:
				SchemaAccountAliasState.observedVersion,
			observedAt: SchemaAccountAliasState.observedAt,
		})
		.from(SchemaAccountAliasState)
		.where(
			and(
				inArray(
					SchemaAccountAliasState.accountAddress,
					accounts,
				),
				eq(SchemaAccountAliasState.network, network),
			),
		);
	return new Map(
		rows.map((row) => [row.accountAddress, row]),
	);
};

// Moves `observed_at` only while the row still holds what was read.
const touch = async (
	executor: Pick<DatabaseTransaction, 'update'>,
	account: string,
	network: SuiNetwork,
	read: AliasSet,
	readAt: Date,
) => {
	const updated = await executor
		.update(SchemaAccountAliasState)
		.set({
			observedAt: sql`GREATEST(${SchemaAccountAliasState.observedAt}, ${sql.param(readAt, SchemaAccountAliasState.observedAt)})`,
		})
		.where(
			and(
				stateOf(account, network),
				eq(SchemaAccountAliasState.exists, read.exists),
				sql`${SchemaAccountAliasState.observedVersion} IS NOT DISTINCT FROM ${read.version === null ? null : Number(read.version)}`,
			),
		)
		.returning({
			account: SchemaAccountAliasState.accountAddress,
		});
	return updated.length > 0;
};

const difference = (before: string[], after: string[]) => ({
	added: after.filter((a) => !before.includes(a)).sort(),
	removed: before.filter((a) => !after.includes(a)).sort(),
});

// Replaces the mirrored set and returns the difference; null when the mirror is as new already.
const replaceSet = async (
	tx: DatabaseTransaction,
	address: string,
	network: SuiNetwork,
	read: AliasSet,
	readAt: Date,
) => {
	const state = {
		exists: read.exists,
		observedVersion:
			read.version === null ? null : Number(read.version),
		observedAt: readAt,
	};
	const written = await tx
		.insert(SchemaAccountAliasState)
		.values({ accountAddress: address, network, ...state })
		.onConflictDoUpdate({
			target: [
				SchemaAccountAliasState.accountAddress,
				SchemaAccountAliasState.network,
			],
			set: state,
			setWhere: sql`${SchemaAccountAliasState.observedVersion} IS NULL OR ${SchemaAccountAliasState.observedVersion} < EXCLUDED.observed_version`,
		})
		.returning({
			address: SchemaAccountAliasState.accountAddress,
		});
	if (written.length === 0) return null;

	const before = await mirroredAliasSet(
		tx,
		address,
		network,
	);
	await tx
		.delete(SchemaAccountAliases)
		.where(
			and(
				eq(SchemaAccountAliases.accountAddress, address),
				eq(SchemaAccountAliases.network, network),
			),
		);
	if (read.exists)
		await tx.insert(SchemaAccountAliases).values(
			read.aliases.map((aliasAddress) => ({
				accountAddress: address,
				network,
				aliasAddress,
			})),
		);
	return difference(before, read.aliases);
};

// For an address that is no account: no events. False when the mirror is as new already.
export const mirrorAliasSet = (
	address: string,
	network: SuiNetwork,
	read: AliasSet,
	readAt: Date,
) =>
	db.transaction(
		async (tx) =>
			(await replaceSet(
				tx,
				address,
				network,
				read,
				readAt,
			)) !== null,
	);

const findExecutedAliasProposals = async (
	account: string,
	network: SuiNetwork,
): Promise<Settlement[]> => {
	const open = await findAliasProposals(
		db,
		account,
		network,
		[ProposalStatus.PENDING, ProposalStatus.CANCELLED],
	);
	const settlements: Settlement[] = [];
	for (const group of chunk(open, LOOKUP_GROUP_SIZE)) {
		const outcomes = await Promise.all(
			group.map((proposal) =>
				lookUpOnChainOutcome(network, proposal.digest),
			),
		);
		group.forEach((proposal, i) => {
			const outcome = outcomes[i];
			if (outcome) settlements.push({ proposal, outcome });
		});
	}
	return settlements;
};

// Accepts each key that an executed change among `digests` adds at an alias in `added`, and that signed it.
const acceptKeysThatSigned = async (
	tx: DatabaseTransaction,
	account: string,
	network: SuiNetwork,
	added: string[],
	digests: string[],
) => {
	if (added.length === 0) return;
	const changes = await tx
		.select({
			id: SchemaProposals.id,
			digest: SchemaProposals.digest,
			transactionBytes: SchemaProposals.transactionBytes,
		})
		.from(SchemaProposals)
		.where(
			and(
				inArray(SchemaProposals.digest, [
					...new Set(digests),
				]),
				eq(SchemaProposals.accountAddress, account),
				eq(SchemaProposals.network, network),
				eq(SchemaProposals.status, ProposalStatus.SUCCESS),
			),
		);
	for (const change of changes) {
		const signerChange = signerChangeIn(
			change.transactionBytes,
		)?.change;
		if (
			!signerChange ||
			!added.includes(signerChange.newSet.address)
		)
			continue;
		const replaced = new Set(
			signerChange.oldSet.members.map((m) => m.publicKey),
		);
		const newKeys = new Set(
			signerChange.newSet.members
				.map((m) => m.publicKey)
				.filter((key) => !replaced.has(key)),
		);
		const signatures = await tx
			.select({
				publicKey: SchemaProposalSignatures.publicKey,
				signature: SchemaProposalSignatures.signature,
			})
			.from(SchemaProposalSignatures)
			.where(
				eq(SchemaProposalSignatures.proposalId, change.id),
			);
		// Key rows are locked in the order creation locks them, so writers sharing keys can't deadlock.
		const signed = signatures
			.filter(({ publicKey }) => newKeys.has(publicKey))
			.toSorted((a, b) =>
				a.publicKey < b.publicKey ? -1 : 1,
			);
		for (const { publicKey, signature } of signed)
			await acceptAddedKey(tx, {
				accountAddress: account,
				key: publicKey,
				digest: change.digest,
				network,
				signature,
			});
	}
};

const writeMirror = (
	account: string,
	network: SuiNetwork,
	read: AliasSet,
	readAt: Date,
	settlements: Settlement[],
): Promise<AliasRefreshResult> =>
	db.transaction(async (tx) => {
		await lockAccount(tx, account);
		const readRow = async () =>
			(
				await tx
					.select()
					.from(SchemaAccountAliasState)
					.where(stateOf(account, network))
			)[0];
		const kept = (row: StateRow): AliasRefreshResult => ({
			accountAddress: account,
			outcome: 'kept',
			...mirrored(row),
		});
		const row = await readRow();

		if (row && isBehind(row, read)) return kept(row);
		if (row && sameAs(row, read)) {
			await touch(tx, account, network, read, readAt);
			return {
				accountAddress: account,
				outcome: 'unchanged',
				...mirrored(row),
			};
		}

		for (const { proposal, outcome } of settlements)
			await recordOnChainOutcome(tx, proposal, outcome);
		const changed = await replaceSet(
			tx,
			account,
			network,
			read,
			readAt,
		);
		// The indexer wrote it meanwhile, before it saw the account.
		if (!changed) return kept(await readRow());

		if (!read.exists)
			return {
				accountAddress: account,
				outcome: 'updated',
				exists: false,
				version: null,
				digest: null,
				added: [],
				removed: [],
			};

		const { added, removed } = changed;
		const proof = {
			kind: 'chain',
			digest: read.previousTransaction,
			objectVersion: read.version,
		} as const;
		for (const [action, subjects] of [
			['alias.added', added],
			['alias.removed', removed],
		] as const)
			for (const subject of subjects)
				await recordAccountEvent(tx, {
					action,
					accountAddress: account,
					actor: SYSTEM_ACTOR,
					subject,
					network,
					proof,
				});
		await acceptKeysThatSigned(
			tx,
			account,
			network,
			added,
			[
				read.previousTransaction,
				...settlements
					.filter(
						({ outcome }) =>
							outcome.status === ProposalStatus.SUCCESS,
					)
					.map(({ proposal }) => proposal.digest),
			],
		);

		return {
			accountAddress: account,
			outcome: 'updated',
			exists: true,
			version: read.version,
			digest: read.previousTransaction,
			added,
			removed,
		};
	});

const refreshOne = async (
	account: string,
	network: SuiNetwork,
	read: AliasSet | Error,
	row: StateRow | undefined,
	readAt: Date,
	settlements?: Settlement[],
): Promise<AliasRefreshResult> => {
	if (read instanceof Error)
		return {
			accountAddress: account,
			outcome: 'failed',
			error: read,
		};
	try {
		if (
			row &&
			sameAs(row, read) &&
			(await touch(db, account, network, read, readAt))
		)
			return {
				accountAddress: account,
				outcome: 'unchanged',
				...mirrored(row),
			};
		return await writeMirror(
			account,
			network,
			read,
			readAt,
			settlements ??
				(read.exists
					? await findExecutedAliasProposals(
							account,
							network,
						)
					: []),
		);
	} catch (error) {
		return {
			accountAddress: account,
			outcome: 'failed',
			error: toError(error),
		};
	}
};

// Updates the mirror with the set a transaction left, and records `settlements` with it, unless the set is already there.
export const applyAliasSet = async (
	account: string,
	network: SuiNetwork,
	set: AliasSet,
	changedAt: Date,
	settlements: Settlement[],
) => {
	const rows = await readStateRows([account], network);
	return refreshOne(
		account,
		network,
		set,
		rows.get(account),
		changedAt,
		settlements,
	);
};

type AliasSetSource = (network: SuiNetwork) => {
	loadMany: (
		accounts: string[],
	) => Promise<(AliasSet | Error)[]>;
};

// Updates the mirror with the alias sets `loaders` reads, by default from the chain. The addresses must be accounts.
export const refreshAliases = async (
	accountAddresses: string[],
	network: SuiNetwork,
	loaders: AliasSetSource = aliasSetLoaders,
	readAt = new Date(),
): Promise<AliasRefreshResult[]> => {
	const inputs = accountAddresses.map((address) =>
		normalizeSuiAddress(address),
	);
	const accounts = [...new Set(inputs)];
	if (accounts.length === 0) return [];

	const reads = await loaders(network).loadMany(accounts);
	const readOf = new Map(
		accounts.map((account, i) => [account, reads[i]]),
	);
	const rows = await readStateRows(accounts, network);

	const results = new Map<string, AliasRefreshResult>();
	for (const group of chunk(accounts, WRITE_GROUP_SIZE))
		for (const result of await Promise.all(
			group.map((account) =>
				refreshOne(
					account,
					network,
					readOf.get(account)!,
					rows.get(account),
					readAt,
				),
			),
		))
			results.set(result.accountAddress, result);
	return inputs.map((account) => results.get(account)!);
};

const neverEnabled: AliasSetSource = () => ({
	loadMany: async (accounts) =>
		accounts.map((account) => ({
			exists: false,
			objectId: deriveAliasesObjectId(account),
			version: null,
			previousTransaction: null,
			aliases: [account],
		})),
});

export const STALE_REFRESH_OUTCOMES = [
	'skipped',
	'not_covered',
] as const;

// Where the indexer is current, the mirror holds every set the chain has.
const refreshStale = async (
	accounts: string[],
	network: SuiNetwork,
	loaders: AliasSetLoaders,
): Promise<StaleAliasRefreshResult[]> => {
	if (accounts.length === 0) return [];
	const count = (
		outcome: (typeof STALE_REFRESH_OUTCOMES)[number],
	) =>
		aliasStaleRefreshes.inc(
			{ network, outcome },
			accounts.length,
		);
	// Before the rows, so they hold every change up to it.
	const covered = (
		await readIndexerState({ kind: 'alias', network })
	)?.coveredThrough;
	if (!covered || !isWithinMaxAge(covered)) {
		count('not_covered');
		return refreshAliases(accounts, network, loaders);
	}

	count('skipped');
	const rows = await readStateRows(accounts, network);
	const missing = accounts.filter(
		(account) => !rows.has(account),
	);
	return [
		...[...rows.values()].map((row) => ({
			accountAddress: row.accountAddress,
			outcome: 'fresh' as const,
			...mirrored(row),
		})),
		...(await refreshAliases(
			missing,
			network,
			neverEnabled,
			covered,
		)),
	];
};

// Refreshes only the accounts whose state is missing or older than the max age.
export const refreshStaleAliases = async (
	accountAddresses: string[],
	network: SuiNetwork,
	loaders: AliasSetLoaders = aliasSetLoaders,
): Promise<StaleAliasRefreshResult[]> => {
	const inputs = accountAddresses.map((address) =>
		normalizeSuiAddress(address),
	);
	const accounts = [...new Set(inputs)];
	const rows = await readStateRows(accounts, network);
	const now = Date.now();
	const stale = accounts.filter((account) =>
		needsRefresh(rows.get(account), now),
	);
	const refreshed = new Map(
		(await refreshStale(stale, network, loaders)).map(
			(result) => [result.accountAddress, result],
		),
	);

	return inputs.map((account) => {
		const result = refreshed.get(account);
		if (result) return result;
		return {
			accountAddress: account,
			outcome: 'fresh',
			...mirrored(rows.get(account)!),
		};
	});
};

// Whether the alias object exists on the network, as last mirrored.
export const aliasObjectExists = async (
	accountAddress: string,
	network: SuiNetwork,
) =>
	(await readStateRows([accountAddress], network)).get(
		accountAddress,
	)?.exists ?? false;

const ALIAS_READ_WAIT_MS = 2_000;

// For readers that answer from the mirror: a read still out after the wait finishes on its own.
export const waitForAliasReads = async (
	reads: Promise<unknown>,
) => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			reads,
			new Promise((resolve) => {
				timer = setTimeout(resolve, ALIAS_READ_WAIT_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
};

// For writers: throws when the account needed a refresh and it failed.
export const requireFreshAliases = async (
	accountAddress: string,
	network: SuiNetwork,
	loaders: AliasSetLoaders = aliasSetLoaders,
): Promise<
	Exclude<StaleAliasRefreshResult, { outcome: 'failed' }>
> => {
	const account = normalizeSuiAddress(accountAddress);
	// A lock timeout keeps the API's own "busy" answer.
	const unavailable = (cause: unknown) => {
		if (isLockTimeout(cause)) return cause;
		aliasStateUnavailable.inc({ network });
		return new AliasStateUnavailableError(
			account,
			network,
			{
				cause,
			},
		);
	};
	let result: StaleAliasRefreshResult;
	try {
		[result] = await refreshStaleAliases(
			[account],
			network,
			loaders,
		);
	} catch (error) {
		throw unavailable(error);
	}
	if (result.outcome === 'failed')
		throw unavailable(result.error);
	return result;
};
