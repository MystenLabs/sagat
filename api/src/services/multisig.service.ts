// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Signer set flows. They take plain input and the caller's keys (from the
 * JWT, or recovered from a signature), throw the errors in `../errors`, and
 * return domain objects (rows, or rows grouped with what belongs to them,
 * like `MultisigAccount`): each router maps them to its own response shapes.
 */

import { PersonalMessages } from '@mysten/sagat';
import { type PublicKey } from '@mysten/sui/cryptography';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { Transaction } from '@mysten/sui/transactions';
import {
	isValidSuiAddress,
	normalizeSuiAddress,
} from '@mysten/sui/utils';
import {
	and,
	asc,
	eq,
	inArray,
	type SQL,
} from 'drizzle-orm';

import { LIMITS } from '../constants/limits';
import { db } from '../db';
import {
	AccountSignerSetStatus,
	MAX_ACCOUNT_NAME_LENGTH,
	ProposalStatus,
	SchemaAccountKeys,
	SchemaAccountProposers,
	SchemaAccounts,
	SchemaAccountSignerSets,
	SchemaProposals,
	SchemaSignerSetMembers,
	SchemaSignerSets,
	type SignerSet,
	type SignerSetMember,
	type SignerSetOrigin,
	type SignerSetWithMembers,
} from '../db/schema';
import {
	lockAccount,
	type DatabaseTransaction,
} from '../db/transaction';
import {
	ApiAuthError,
	CommonError,
	NotFoundError,
	ValidationError,
} from '../errors';
import {
	AccountKeyLabelsDataLoader,
	type KeyLabels,
} from '../loaders/account-keys.loader';
import {
	AccountProposersDataLoader,
	type Proposer,
} from '../loaders/account-proposers.loader';
import { SignerSetDataLoader } from '../loaders/signer-set.loader';
import {
	queryAllOwnedObjects,
	type SuiNetwork,
} from '../utils/client';
import { isCoinReservation } from '../utils/coin-reservation';
import {
	compareStrings,
	unwrap,
} from '../utils/collections';
import { validateIsoExpiry } from '../utils/expiry';
import { parsePublicKey } from '../utils/pubKey';
import { normalizeText } from '../utils/text';
import {
	getProposersWithLatestEvents,
	isRecordedSignature,
	recordAccountEvent,
	type ProposerWithLatestEvent,
} from './account-events.service';
import { normalizeKeyLabels } from './account-keys.service';
import {
	expandSignerSetsWithMembers,
	registerPublicKeyStrings,
} from './addresses.service';
import {
	answerInvitation,
	assertKeyBelowMultisigLimit,
} from './invitations.service';
import {
	isAccountSigner,
	notAcceptedSignerError,
} from './membership.service';
import {
	assertCanonicalSignature,
	verifyMemberSignedMessage,
	verifySignedMessage,
} from './signatures.service';
import { signerChangeIn } from './signer-changes.service';
import {
	actingSetsOn,
	keyAnswer,
	listActingAccounts,
	ORIGINAL_SET,
	originalSigners,
	resolveAccountSigners,
	resolveSigners,
	signsFor,
	type AccountSigners,
	type SignerScope,
} from './signers.service';

// Returns the signer set with its members.
export const getSignerSet = async (address: string) => {
	const signerSet = await SignerSetDataLoader.load(address);
	if (!signerSet) throw new NotFoundError();
	return signerSet;
};

// Who created each account and when: its `(A, A)` row in `account_signer_sets`.
const getAccountOrigins = async (
	addresses: string[],
): Promise<Map<string, SignerSetOrigin>> => {
	const rows = await db
		.select({
			address: SchemaAccountSignerSets.accountAddress,
			draftedBy: SchemaAccountSignerSets.draftedBy,
			createdAt: SchemaAccountSignerSets.createdAt,
		})
		.from(SchemaAccountSignerSets)
		.where(
			and(
				inArray(
					SchemaAccountSignerSets.accountAddress,
					addresses,
				),
				eq(
					SchemaAccountSignerSets.signerSetAddress,
					SchemaAccountSignerSets.accountAddress,
				),
			),
		);
	return new Map(
		rows.map(({ address, ...origin }) => [address, origin]),
	);
};

export const getAccountOrigin = async (
	address: string,
): Promise<SignerSetOrigin | null> =>
	(await getAccountOrigins([address])).get(address) ?? null;

/**
 * What the legacy routes call a multisig: a signer set that is the
 * original composition of the account with the same address, with the
 * account's proposers, its labels for the keys, and who created it.
 */
export type MultisigAccount = {
	signerSet: SignerSetWithMembers;
	proposers: Proposer[];
	labels: KeyLabels;
	// Who created it and when. A signer set without it is not a multisig.
	origin: SignerSetOrigin;
};

// A `MultisigAccount` whose proposers carry their newest add or remove event.
export type MultisigAccountWithProposerEvents = Omit<
	MultisigAccount,
	'proposers'
> & {
	proposers: ProposerWithLatestEvent[];
};

// An account with its signers under the scope it was read with.
export type MultisigAccountWithSigners = MultisigAccount & {
	signers: AccountSigners;
};

// The multisig at `address`, for a caller holding one of its keys (accepted
// or not), with its proposers' newest add or remove events. A signer set
// without the account's link row for its original composition (a draft for
// another account) is not a multisig to legacy clients.
export const getMultisigAccount = async ({
	address,
	callerKeys,
	scope,
}: {
	address: string;
	callerKeys: PublicKey[];
	scope: SignerScope;
}): Promise<
	MultisigAccountWithProposerEvents & {
		signers: AccountSigners;
	}
> => {
	if (scope.kind === 'acting') {
		const signers = await resolveAccountSigners(
			address,
			scope,
		);
		// Also for an address that is no account, so the answer reveals nothing.
		if (
			!signers ||
			!signsFor(
				signers,
				callerKeys.map((key) => key.toSuiPublicKey()),
				false,
			)
		)
			throw new ApiAuthError('NotAnAccountSigner');

		const [origin, proposers, labels] = await Promise.all([
			getAccountOrigin(address),
			getProposersWithLatestEvents(address),
			AccountKeyLabelsDataLoader.load(address),
		]);
		const signerSet = signers.originalSet;
		if (!signerSet || !origin) throw new NotFoundError();
		return {
			signerSet,
			proposers,
			labels,
			origin,
			signers,
		};
	}

	if (
		!(await isAccountSigner(address, callerKeys, {
			acceptedOnly: false,
			scope,
		}))
	)
		throw new ApiAuthError('AccessDenied');

	const [signerSet, origin, proposers, labels] =
		await Promise.all([
			SignerSetDataLoader.load(address),
			getAccountOrigin(address),
			getProposersWithLatestEvents(address),
			AccountKeyLabelsDataLoader.load(address),
		]);
	if (!signerSet || !origin) throw new NotFoundError();
	return {
		signerSet,
		proposers,
		labels,
		origin,
		signers: originalSigners(signerSet),
	};
};

type MultisigAccountRow = SignerSetOrigin & {
	address: string;
};

// Signer sets with a member matching `where`, with who drafted them and
// when. Legacy clients only see signer sets that have their account's link
// row for the original composition, `(A, A)` in `account_signer_sets`: a
// signer set drafted for another account would otherwise show up as a
// standalone multisig.
const selectMultisigAccounts = async (
	where: SQL | undefined,
): Promise<MultisigAccountRow[]> =>
	db
		.selectDistinct({
			address: SchemaSignerSetMembers.signerSetAddress,
			draftedBy: SchemaAccountSignerSets.draftedBy,
			createdAt: SchemaAccountSignerSets.createdAt,
		})
		.from(SchemaSignerSetMembers)
		.innerJoin(
			SchemaAccountSignerSets,
			and(
				eq(
					SchemaAccountSignerSets.accountAddress,
					SchemaSignerSetMembers.signerSetAddress,
				),
				eq(
					SchemaAccountSignerSets.signerSetAddress,
					SchemaSignerSetMembers.signerSetAddress,
				),
			),
		)
		.where(where);

// Signer sets with their account's proposers, key labels and origin.
const loadMultisigAccounts = async (
	rows: MultisigAccountRow[],
): Promise<MultisigAccountWithSigners[]> => {
	const origins = new Map(
		rows.map(({ address, ...origin }) => [address, origin]),
	);
	const signerSets = await expandSignerSetsWithMembers([
		...origins.keys(),
	]);
	const accountAddresses = signerSets.map((s) => s.address);
	const [proposers, labels] = await Promise.all([
		AccountProposersDataLoader.loadMany(accountAddresses),
		AccountKeyLabelsDataLoader.loadMany(accountAddresses),
	]);
	return signerSets.map((signerSet, i) => {
		const accountProposers = unwrap(proposers[i]);
		const keyLabels = unwrap(labels[i]);
		// Each signer set was loaded from a row, so it has one.
		const origin = origins.get(signerSet.address);
		if (!origin)
			throw new Error(
				`No origin for signer set ${signerSet.address}`,
			);
		return {
			signerSet,
			proposers: accountProposers,
			labels: keyLabels,
			origin,
			signers: originalSigners(signerSet),
		};
	});
};

// The accounts with their signers under the acting scope, by address. An
// account with no original set or no origin row is left out.
const loadActingAccounts = async (
	addresses: string[],
	scope: SignerScope,
): Promise<Map<string, MultisigAccountWithSigners>> => {
	const result = new Map<
		string,
		MultisigAccountWithSigners
	>();
	if (addresses.length === 0) return result;

	const [signers, origins, proposers, labels] =
		await Promise.all([
			resolveSigners(addresses, scope),
			getAccountOrigins(addresses),
			AccountProposersDataLoader.loadMany(addresses),
			AccountKeyLabelsDataLoader.loadMany(addresses),
		]);

	addresses.forEach((address, i) => {
		const accountSigners = signers.get(address);
		const origin = origins.get(address);
		if (!accountSigners?.originalSet || !origin) return;
		result.set(address, {
			signerSet: accountSigners.originalSet,
			proposers: unwrap(proposers[i]),
			labels: unwrap(labels[i]),
			origin,
			signers: accountSigners,
		});
	});
	return result;
};

// The accounts of the rows, in order of address. The rows only propose; the resolver decides.
const actingAccountsOf = (
	rows: { accountAddress: string; publicKey: string }[],
	accounts: Map<string, MultisigAccountWithSigners>,
	decides: (
		signers: AccountSigners,
		publicKey: string,
	) => boolean,
) =>
	rows
		.flatMap(({ accountAddress, publicKey }) => {
			const account = accounts.get(accountAddress);
			return account && decides(account.signers, publicKey)
				? [account]
				: [];
		})
		.sort((a, b) =>
			compareStrings(
				a.signerSet.address,
				b.signerSet.address,
			),
		);

/**
 * The multisigs each of the caller's keys has accepted, by public key, in
 * the order of `callerKeys`.
 */
export const listConnections = async ({
	callerKeys,
	scope,
}: {
	callerKeys: PublicKey[];
	scope: SignerScope;
}): Promise<Map<string, MultisigAccountWithSigners[]>> => {
	if (scope.kind === 'acting') {
		const keys = callerKeys.map((key) =>
			key.toSuiPublicKey(),
		);
		const rows = await listActingAccounts(
			keys,
			scope.network,
			'accepted',
		);
		const accounts = await loadActingAccounts(
			[...new Set(rows.map((row) => row.accountAddress))],
			scope,
		);
		const grouped = new Map<
			string,
			MultisigAccountWithSigners[]
		>();
		for (const key of keys)
			if (!grouped.has(key))
				grouped.set(
					key,
					actingAccountsOf(
						rows.filter((row) => row.publicKey === key),
						accounts,
						(signers, publicKey) =>
							signsFor(signers, [publicKey], true),
					),
				);
		return grouped;
	}

	const whereConditions = [
		inArray(
			SchemaSignerSetMembers.publicKey,
			callerKeys.map((pubKey) => pubKey.toSuiPublicKey()),
		),
		eq(SchemaSignerSetMembers.isAccepted, true),
		eq(SchemaSignerSetMembers.isRejected, false),
	];

	// Step 1: Find multisigs that the given publicKeys belong to
	const rows = await selectMultisigAccounts(
		and(...whereConditions),
	);

	// Step 2: Expand multisigs to full objects with all members
	const multisigs = await loadMultisigAccounts(rows);

	const grouped = new Map<
		string,
		MultisigAccountWithSigners[]
	>();

	for (const pubkey of callerKeys) {
		const pubKeyBase64 = pubkey.toSuiPublicKey();
		// shouldnt really happen
		if (grouped.has(pubKeyBase64)) continue;

		// Only include accepted multisigs for individual public keys.
		grouped.set(
			pubKeyBase64,
			multisigs.filter(({ signerSet }) =>
				signerSet.members.some(
					(m) =>
						m.publicKey === pubKeyBase64 && m.isAccepted,
				),
			),
		);
	}

	return grouped;
};

/**
 * The multisigs `publicKey` is invited to and has not answered, or with
 * `showRejected`, the ones it rejected. `publicKey` must be one of the
 * caller's keys.
 */
export const listInvitations = async ({
	publicKey,
	showRejected,
	callerKeys,
	scope,
}: {
	publicKey: string;
	showRejected: boolean;
	callerKeys: PublicKey[];
	scope: SignerScope;
}): Promise<MultisigAccountWithSigners[]> => {
	if (
		!callerKeys.some(
			(pubKey) => pubKey.toSuiPublicKey() === publicKey,
		)
	)
		throw new ValidationError('You are not authorized.');

	if (scope.kind === 'acting')
		return listActingInvitations({
			publicKeys: [publicKey],
			showRejected,
			network: scope.network,
		});

	const whereConditions = [
		eq(SchemaSignerSetMembers.publicKey, publicKey),
		showRejected
			? eq(SchemaSignerSetMembers.isRejected, true)
			: and(
					eq(SchemaSignerSetMembers.isAccepted, false),
					eq(SchemaSignerSetMembers.isRejected, false),
				),
	];

	// Step 1: Find multisigs for this public key's invitations
	const rows = await selectMultisigAccounts(
		and(...whereConditions),
	);

	// Step 2: Expand multisigs to full objects with all members
	return await loadMultisigAccounts(rows);
};

// Accounts where a key is in an acting set and has not answered, or with `showRejected`, rejected; each once.
export const listActingInvitations = async ({
	publicKeys,
	showRejected,
	network,
}: {
	publicKeys: string[];
	showRejected: boolean;
	network: SuiNetwork;
}): Promise<MultisigAccountWithSigners[]> => {
	const answer = showRejected ? 'rejected' : 'invited';
	const rows = await listActingAccounts(
		publicKeys,
		network,
		answer,
	);
	const accounts = actingAccountsOf(
		rows,
		await loadActingAccounts(
			[...new Set(rows.map((row) => row.accountAddress))],
			actingSetsOn(network),
		),
		(signers, key) => keyAnswer(signers, key) === answer,
	);
	return accounts.filter(
		(account, i) =>
			i === 0 ||
			accounts[i - 1].signerSet.address !==
				account.signerSet.address,
	);
};

/**
 * Bounds the member count of a create request. Pure and cheap, so the
 * create route runs it before anything is sized by `publicKeys.length`:
 * an unbounded length from the request body must never reach an
 * allocation.
 */
export const validateMemberCount = (members: unknown) => {
	if (
		!Array.isArray(members) ||
		members.length > LIMITS.maxMembersPerMultisig ||
		members.length < LIMITS.minMembersPerMultisig
	) {
		throw new ValidationError(
			`Addresses cannot be more than ${LIMITS.maxMembersPerMultisig} or less than ${LIMITS.minMembersPerMultisig}`,
		);
	}
};

export const validateQuorum = async (
	addresses: string[],
	weights: number[],
	threshold: number,
) => {
	if (
		!Array.isArray(weights) ||
		addresses.length !== weights.length
	) {
		throw new ValidationError(
			'Addresses and weights must be the same length',
		);
	}

	validateMemberCount(addresses);

	// validate weights.
	weights.forEach((weight) => {
		if (!Number.isInteger(weight)) {
			throw new ValidationError(
				'Weights must be whole numbers',
			);
		}
		if (weight <= 0) {
			throw new ValidationError(
				'Weights must be greater than 0',
			);
		}
		if (weight > 255) {
			throw new ValidationError(
				'Weights must be less than 256',
			);
		}
	});

	// prevent duplicates
	const uniqueAddresses = Array.from(new Set(addresses));
	if (uniqueAddresses.length !== addresses.length) {
		throw new ValidationError('Addresses must be unique');
	}

	if (!Number.isInteger(threshold)) {
		throw new ValidationError(
			'Threshold must be a whole number',
		);
	}

	if (
		threshold >
		weights.reduce((acc, weight) => acc + weight, 0)
	) {
		throw new ValidationError(
			'Threshold must be less than the sum of weights',
		);
	}

	if (threshold < 1) {
		throw new ValidationError(
			'Threshold must be greater or equal to 1',
		);
	}
};

// Get a list of pending proposals for a given multisig address.
export const getPendingProposals = async (
	multisigAddress: string,
	network: string,
	executor: Pick<DatabaseTransaction, 'query'>,
) => {
	const proposals =
		await executor.query.SchemaProposals.findMany({
			where: and(
				eq(SchemaProposals.accountAddress, multisigAddress),
				eq(SchemaProposals.status, ProposalStatus.PENDING),
				eq(SchemaProposals.network, network),
			),
		});
	return proposals;
};

// Extracts all the owned or receiving objects from a supplied transaction.
const extractOwnedObjects = (tx: Transaction) => {
	const { inputs, gasData } = tx.getData();
	const refs = [
		...inputs.flatMap((input) =>
			input.$kind !== 'Object'
				? []
				: input.Object.$kind === 'ImmOrOwnedObject'
					? [input.Object.ImmOrOwnedObject]
					: input.Object.$kind === 'Receiving'
						? [input.Object.Receiving]
						: [],
		),
		...(gasData?.payment || []),
	];
	return refs
		.filter((ref) => !isCoinReservation(ref))
		.map((ref) => ref.objectId);
};

// Returns the objects of a proposed transaction that no other pending
// proposal can use: the address-owned objects it uses or receives. Immutable
// objects can be shared between proposals.
export const getExclusiveObjects = async (
	proposedTransaction: Transaction,
	network: SuiNetwork,
) => {
	const objects = await queryAllOwnedObjects(
		extractOwnedObjects(proposedTransaction),
		network,
	);
	return objects.map((obj) => obj.objectId);
};

// Validates a proposed transaction against the pending proposals of its
// account. It locks the account until `tx` ends, so the caller must insert
// the proposal in the same transaction.
export const validateProposedTransaction = async (
	tx: DatabaseTransaction,
	proposedTransaction: Transaction,
	exclusiveObjects: string[],
	multisigAddress: string,
	network: SuiNetwork,
	usedObjectsRefusal: (ids: string[]) => string,
) => {
	await lockAccount(tx, multisigAddress);

	const pendingProposals = await getPendingProposals(
		multisigAddress,
		network,
		tx,
	);

	if (pendingProposals.length >= 10) {
		throw new ValidationError(
			'You cannot have more than 10 pending proposals at the same time. Please cancel or execute some proposals before proceeding.',
		);
	}

	const digest = await proposedTransaction.getDigest({
		restrictedMoveCalls: [],
	});
	if (pendingProposals.some((p) => p.digest === digest)) {
		throw new ValidationError(
			'A proposal with the same digest already exists.',
		);
	}

	// Make sure none of our exclusive objects is used by a pending proposal.
	const pendingObjects = new Set(
		pendingProposals.flatMap((proposal) =>
			extractOwnedObjects(
				Transaction.from(proposal.transactionBytes),
			),
		),
	);
	const usedObjects = exclusiveObjects.filter((id) =>
		pendingObjects.has(id),
	);

	if (usedObjects.length > 0) {
		throw new ValidationError(
			usedObjectsRefusal(usedObjects),
		);
	}
};

export type CreateSignerSetInput = {
	publicKeys: string[];
	weights: number[];
	threshold: number;
	// Unvalidated until `normalizeText`.
	name?: unknown;
	// Optional, aligned with `publicKeys`: what this account calls each
	// key. Unvalidated until `normalizeKeyLabels`.
	labels?: unknown;
};

export type CreatedSignerSet = {
	signerSet: SignerSet;
	members: SignerSetMember[];
	// The labels that were set, by public key.
	labels: KeyLabels;
	origin: SignerSetOrigin;
};

// Writes a composition and its members unless its address exists; `inserted` is the new row.
export const insertSignerSet = async (
	tx: DatabaseTransaction,
	signerSet: typeof SchemaSignerSets.$inferInsert,
	members: (typeof SchemaSignerSetMembers.$inferInsert)[],
) => {
	const [inserted] = await tx
		.insert(SchemaSignerSets)
		.values(signerSet)
		.onConflictDoNothing({
			target: SchemaSignerSets.address,
		})
		.returning();
	return {
		inserted,
		members: inserted
			? await tx
					.insert(SchemaSignerSetMembers)
					.values(members)
					.returning()
			: [],
	};
};

/**
 * Creates a signer set together with the account of the same address, as
 * the account's original signer set. The caller's keys that are in the
 * composition accept right away.
 */
export const createSignerSet = async ({
	publicKeys,
	weights,
	threshold,
	name: rawName,
	labels: rawLabels,
	callerKeys,
}: CreateSignerSetInput & {
	callerKeys: PublicKey[];
}): Promise<CreatedSignerSet> => {
	// Pure checks first, before anything is written. The member count is
	// bounded before anything is sized by it.
	validateMemberCount(publicKeys);
	const labels = normalizeKeyLabels(
		rawLabels,
		publicKeys.length,
	);
	const name = normalizeText(rawName, {
		maxLength: MAX_ACCOUNT_NAME_LENGTH,
		errors: {
			notAString: 'The name must be a string or null.',
			forbiddenCharacters:
				'The name may not contain control or formatting characters.',
			tooLong: `The name must be at most ${MAX_ACCOUNT_NAME_LENGTH} characters.`,
		},
	});

	// Register all public keys first
	await registerPublicKeyStrings(publicKeys);

	// Parse all public keys and get their addresses
	const parsedPubKeys: PublicKey[] = [];
	const addresses: string[] = [];

	for (const pubKeyStr of publicKeys) {
		const parsedKey = parsePublicKey(pubKeyStr);
		const address = parsedKey.toSuiAddress();

		parsedPubKeys.push(parsedKey);
		addresses.push(address);
	}

	// Validate the quorum with computed addresses
	await validateQuorum(addresses, weights, threshold);

	// Anyone holding a key may set up a multisig for others, but only a
	// member may name its keys: labels are shown to every member and there
	// is no route to change them, so an outsider must not get to write them.
	const callerIsMember = callerKeys.some((k) =>
		addresses.includes(k.toSuiAddress()),
	);
	if (!callerIsMember && labels.some((l) => l !== null))
		throw new ValidationError(
			'Only a member of the multisig can label its keys.',
		);

	// The caller's keys in the composition, which accept on creation.
	const acceptingKeys = parsedPubKeys
		.filter((key) =>
			callerKeys.some(
				(k) => k.toSuiAddress() === key.toSuiAddress(),
			),
		)
		.map((key) => key.toSuiPublicKey());

	// Read back from the bytes, so the stored values are the hashed ones.
	const multisig = new MultiSigPublicKey(
		MultiSigPublicKey.fromPublicKeys({
			threshold,
			publicKeys: parsedPubKeys.map((key, index) => ({
				publicKey: key,
				weight: weights[index],
			})),
		}).toRawBytes(),
	);
	const multisigMembers = multisig.getPublicKeys();

	// add the multisig to the database.
	return await db.transaction(async (tx) => {
		const address = multisig.toSuiAddress();
		const { inserted, members: insertedMembers } =
			await insertSignerSet(
				tx,
				{
					address,
					isVerified: false,
					threshold: multisig.getThreshold(),
					name,
				},
				parsedPubKeys.map((key, index) => ({
					signerSetAddress: address,
					publicKey: key.toSuiPublicKey(),
					weight: multisigMembers[index].weight,
					// If authorization includes the user, we can accept immediately.
					isAccepted: acceptingKeys.includes(
						key.toSuiPublicKey(),
					),
					order: index,
				})),
			);
		// A composition left by a signer change: lock it first, as a fresh insert does.
		if (!inserted)
			await tx
				.select({ address: SchemaSignerSets.address })
				.from(SchemaSignerSets)
				.where(eq(SchemaSignerSets.address, address))
				.for('no key update');

		// A legacy multisig is also an account, so `/v1` sees what the legacy routes created.
		const [account] = await tx
			.insert(SchemaAccounts)
			.values({ address, name })
			.onConflictDoNothing()
			.returning({ address: SchemaAccounts.address });
		if (!account) {
			const whereToFindIt = callerIsMember
				? 'You’ll find it in your accounts or invitations. '
				: '';
			throw new ValidationError(
				`An account with these signers, weights and threshold already exists. ${whereToFindIt}To make a different account, change the signers, weights or threshold.`,
			);
		}

		const msig =
			inserted ??
			(
				await tx
					.update(SchemaSignerSets)
					.set({ isVerified: false, name })
					.where(eq(SchemaSignerSets.address, address))
					.returning()
			)[0];

		// Checked after the insert so a duplicate still fails as one. Keys are
		// locked in sorted order so creations sharing keys can't deadlock.
		for (const key of acceptingKeys.toSorted())
			await assertKeyBelowMultisigLimit(
				tx,
				key,
				msig.address,
				'original',
			);

		// The multisig is the account's original signer set. The creator is
		// the first authenticated key in the composition, else the first
		// authenticated key.
		const creator =
			callerKeys.find((k) =>
				addresses.includes(k.toSuiAddress()),
			) ?? callerKeys[0];
		const [origin] = await tx
			.insert(SchemaAccountSignerSets)
			.values({
				accountAddress: msig.address,
				signerSetAddress: msig.address,
				label: name,
				status: AccountSignerSetStatus.INVITING,
				draftedBy: creator.toSuiAddress(),
			})
			.returning({
				draftedBy: SchemaAccountSignerSets.draftedBy,
				createdAt: SchemaAccountSignerSets.createdAt,
			});

		let members: SignerSetMember[];
		if (inserted) members = insertedMembers;
		else {
			// The address fixes the composition, so the existing rows are these members.
			if (acceptingKeys.length > 0)
				await tx
					.update(SchemaSignerSetMembers)
					.set({ isAccepted: true })
					.where(
						and(
							eq(
								SchemaSignerSetMembers.signerSetAddress,
								msig.address,
							),
							inArray(
								SchemaSignerSetMembers.publicKey,
								acceptingKeys,
							),
						),
					);
			members = await tx
				.select()
				.from(SchemaSignerSetMembers)
				.where(
					eq(
						SchemaSignerSetMembers.signerSetAddress,
						msig.address,
					),
				)
				.orderBy(asc(SchemaSignerSetMembers.order));
		}

		// The account's names for its keys. Only labelled keys get a row.
		const keyLabels = new Map<string, string>();
		parsedPubKeys.forEach((key, index) => {
			const label = labels[index];
			if (label !== null)
				keyLabels.set(key.toSuiPublicKey(), label);
		});
		if (keyLabels.size > 0)
			await tx.insert(SchemaAccountKeys).values(
				[...keyLabels].map(([publicKey, label]) => ({
					accountAddress: msig.address,
					publicKey,
					label,
					updatedBy: creator.toSuiAddress(),
				})),
			);

		return {
			signerSet: msig,
			members,
			labels: keyLabels,
			origin,
		};
	});
};

/**
 * Accepts an invitation to a signer set, signed by the invited key. Once
 * every member has accepted, the signer set is verified. Returns the signer
 * set as it is after the change, and who created it.
 */
export const acceptInvitation = async ({
	address,
	signature,
}: {
	address: string;
	signature: string;
}): Promise<{
	signerSet: SignerSet;
	origin: SignerSetOrigin | null;
}> => {
	assertCanonicalSignature(signature);

	const pubKey = await verifyMemberSignedMessage({
		accountAddress: address,
		scope: ORIGINAL_SET,
		signature,
		message:
			PersonalMessages.acceptMultisigInvitation(address),
		acceptedOnly: false,
		notMemberError: () =>
			new ValidationError(
				'You are not a member of this multisig',
			),
	});

	// The origin never changes after insert, so it is read outside the
	// transaction.
	const origin = await getAccountOrigin(address);

	const signerSet = await answerInvitation({
		accountAddress: address,
		publicKey: pubKey,
		scopeKind: 'original',
		answer: 'accepted',
		event: {
			action: 'signer_set.accepted',
			subject: address,
			proof: {
				kind: 'signer_set.accept',
				version: 1,
				signature,
			},
		},
	});
	return { signerSet, origin };
};

// Rejects an invitation to a signer set, signed by the invited key.
export const rejectInvitation = async ({
	address,
	signature,
}: {
	address: string;
	signature: string;
}) => {
	if (!isValidSuiAddress(address))
		throw new CommonError('InvalidAddress');

	assertCanonicalSignature(signature);

	// Validate signature with rejection-specific message
	const pubKey = await verifySignedMessage(
		signature,
		PersonalMessages.rejectMultisigInvitation(address),
	);

	const multisig = await getSignerSet(address);

	if (multisig.isVerified)
		throw new ValidationError(
			'Multisig is already verified',
		);

	const member = multisig.members.find(
		(x) => x?.publicKey == pubKey.toSuiPublicKey(),
	);
	if (!member)
		throw new ValidationError(
			'You are not a member of this multisig',
		);

	if (member.isAccepted)
		throw new ValidationError(
			'Cannot reject after accepting',
		);

	if (member.isRejected)
		throw new ValidationError(
			'This invitation has already been rejected',
		);

	// Re-checked under the lock, in case an answer landed since the read.
	await answerInvitation({
		accountAddress: address,
		publicKey: pubKey,
		scopeKind: 'original',
		answer: 'rejected',
		event: {
			action: 'signer_set.rejected',
			subject: address,
			proof: {
				kind: 'signer_set.reject',
				version: 1,
				signature,
			},
		},
	});
};

type ProposerChange = {
	// The account (multisig) address.
	address: string;
	proposer: string;
	signature: string;
	expiry: string;
	scope: SignerScope;
	beforeMembership?: () => Promise<void>;
};

// Legacy answers one text; the acting scope tells a signer who has not accepted from no signer.
const notAcceptedMemberError =
	(address: string, scope: SignerScope) =>
	async (signer: PublicKey) =>
		scope.kind === 'acting'
			? notAcceptedSignerError(
					await resolveAccountSigners(address, scope),
					[signer.toSuiPublicKey()],
				)
			: new ApiAuthError('NotAMultisigMember');

// Lower-case `0x` and 64 hex digits.
export const isCanonicalSuiAddress = (address: string) =>
	isValidSuiAddress(address) &&
	normalizeSuiAddress(address) === address;

// Adds or re-confirms an account's external proposer, signed by an accepted member.
export const addProposer = async ({
	address,
	proposer,
	signature,
	expiry,
	scope,
	beforeMembership,
}: ProposerChange) => {
	// Validate the expiry time of the signature.
	validateIsoExpiry(expiry);

	if (!isCanonicalSuiAddress(proposer))
		throw new CommonError('InvalidAddress');

	assertCanonicalSignature(signature);

	const publicKey = await verifyMemberSignedMessage({
		accountAddress: address,
		scope,
		signature,
		message: PersonalMessages.addMultisigProposer(
			proposer,
			address,
			expiry,
		),
		acceptedOnly: true,
		notMemberError: notAcceptedMemberError(address, scope),
		beforeMembership,
	});

	const actor = publicKey.toSuiAddress();

	// Add the proposer to the multisig.
	await db.transaction(async (tx) => {
		// Serializes proposer adds for the account.
		await lockAccount(tx, address);

		// A signature already in the log changes nothing.
		if (
			await isRecordedSignature(tx, {
				accountAddress: address,
				subject: proposer,
				signature,
				actions: ['proposer.added'],
			})
		)
			return;

		const existingProposers =
			await tx.query.SchemaAccountProposers.findMany({
				columns: { address: true },
				where: and(
					eq(
						SchemaAccountProposers.accountAddress,
						address,
					),
				),
			});

		if (
			!existingProposers.some((p) => p.address === proposer)
		) {
			if (
				existingProposers.length >=
				LIMITS.maxProposersPerMultisig
			)
				throw new ValidationError(
					scope.kind === 'acting'
						? 'You have reached the maximum number of proposers for this account.'
						: 'You have reached the maximum number of proposers for this multisig',
				);

			await tx.insert(SchemaAccountProposers).values({
				accountAddress: address,
				address: proposer,
				addedBy: actor,
			});
		}

		await recordAccountEvent(tx, {
			action: 'proposer.added',
			accountAddress: address,
			actor,
			subject: proposer,
			proof: {
				kind: 'proposer.add',
				version: 1,
				signature,
				expiry,
			},
		});
	});
};

// Removes an external proposer from an account, signed by an accepted
// member. The proposer's pending proposals are cancelled, on the scope's
// network only under the acting scope.
export const removeProposer = async ({
	address,
	proposer,
	signature,
	expiry,
	scope,
	beforeMembership,
}: ProposerChange) => {
	// Validate the expiry time of the signature.
	validateIsoExpiry(expiry);

	if (!isCanonicalSuiAddress(proposer))
		throw new CommonError('InvalidAddress');

	assertCanonicalSignature(signature);

	const publicKey = await verifyMemberSignedMessage({
		accountAddress: address,
		scope,
		signature,
		message: PersonalMessages.removeMultisigProposer(
			proposer,
			address,
			expiry,
		),
		acceptedOnly: true,
		notMemberError: notAcceptedMemberError(address, scope),
		beforeMembership,
	});

	// Remove the proposer from the multisig, removing all pending transactions from the proposer.
	return await db.transaction(async (tx) => {
		// First, as this touches proposals before recording takes the lock. Also
		// serializes with proposal creation, which re-checks the proposer under it.
		await lockAccount(tx, address);

		if (
			await isRecordedSignature(tx, {
				accountAddress: address,
				subject: proposer,
				signature,
				actions: [
					'proposer.removed',
					'proposer.removal_unmatched',
				],
			})
		)
			return { removed: false, cancelledProposals: [] };

		// Cancel all pending transactions from the proposer.
		const pending = await tx
			.select({
				id: SchemaProposals.id,
				transactionBytes: SchemaProposals.transactionBytes,
			})
			.from(SchemaProposals)
			.where(
				and(
					eq(SchemaProposals.accountAddress, address),
					eq(SchemaProposals.proposerAddress, proposer),
					eq(
						SchemaProposals.status,
						ProposalStatus.PENDING,
					),
					scope.kind === 'acting'
						? eq(SchemaProposals.network, scope.network)
						: undefined,
				),
			);
		// Never a signer change: a signer being removed could name its proposer.
		const ids = pending
			.filter(
				(proposal) =>
					signerChangeIn(proposal.transactionBytes) ===
					null,
			)
			.map((proposal) => proposal.id);
		const cancelled =
			ids.length === 0
				? []
				: await tx
						.update(SchemaProposals)
						.set({ status: ProposalStatus.CANCELLED })
						.where(
							and(
								inArray(SchemaProposals.id, ids),
								eq(
									SchemaProposals.status,
									ProposalStatus.PENDING,
								),
							),
						)
						.returning({
							digest: SchemaProposals.digest,
							network: SchemaProposals.network,
						});

		const removed = await tx
			.delete(SchemaAccountProposers)
			.where(
				and(
					eq(
						SchemaAccountProposers.accountAddress,
						address,
					),
					eq(SchemaAccountProposers.address, proposer),
				),
			)
			.returning({
				address: SchemaAccountProposers.address,
			});

		const done = {
			removed: removed.length > 0,
			cancelledProposals: cancelled.map(
				({ digest }) => digest,
			),
		};
		if (removed.length === 0 && cancelled.length === 0)
			return done;

		const actor = publicKey.toSuiAddress();
		const parentId = await recordAccountEvent(tx, {
			action:
				removed.length > 0
					? 'proposer.removed'
					: 'proposer.removal_unmatched',
			accountAddress: address,
			actor,
			subject: proposer,
			proof: {
				kind: 'proposer.remove',
				version: 1,
				signature,
				expiry,
			},
		});

		// Bounded: `validateProposedTransaction` caps pending proposals.
		for (const { digest, network } of cancelled)
			await recordAccountEvent(tx, {
				action: 'proposal.cancelled',
				accountAddress: address,
				actor,
				subject: digest,
				network,
				proof: { kind: 'caused_by', eventId: parentId },
			});
		return done;
	});
};
