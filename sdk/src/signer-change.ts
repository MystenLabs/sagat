// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { bcs } from '@mysten/sui/bcs';
import {
	SIGNATURE_SCHEME_TO_FLAG,
	type PublicKey,
} from '@mysten/sui/cryptography';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import type {
	Transaction,
	TransactionData,
} from '@mysten/sui/transactions';
import {
	isValidSuiAddress,
	normalizeSuiAddress,
} from '@mysten/sui/utils';
import { publicKeyFromSuiBytes } from '@mysten/sui/verify';

import {
	buildAdd,
	buildRemove,
	decodePure,
	deriveAliasesObjectId,
	findAliasCalls,
	MAX_ALIASES,
	usedInputs,
} from './aliases.js';

/** A signer set: threshold, and public keys with weights, in order. */
export interface Composition {
	threshold: number;
	members: readonly { publicKey: string; weight: number }[];
}

export interface SignerChangeEntry {
	type: 'signer_change';
	account: string;
	before: string[];
	after: string[];
}

/** A set in `before` ∪ `after` as read from the note: a signer set with its members by key, or an address with no details. */
export type NoteEntry =
	| {
			type: 'signer_set';
			address: string;
			threshold: number;
			members: { publicKey: string; weight: number }[];
	  }
	| {
			type: 'other_signer_set';
			address: string;
	  };
export type SignerSetEntry = Extract<
	NoteEntry,
	{ type: 'signer_set' }
>;

export type SignerChangeErrorReason =
	/** The transaction carries no composition note. */
	| 'no_note'
	/** A note input is not exactly what the builder writes. */
	| 'not_canonical'
	/** An input that neither a command nor the note uses. */
	| 'extra_input'
	/** Not one `signer_change` input first, mixed versions, key inputs that are not the removed and added sets' members once each in order, or set inputs that don't match `before` ∪ `after`. */
	| 'entries'
	/** The commands are not the alias calls of one signer change. */
	| 'commands'
	/** The removed set or the added set lacks its composition, or in version 2 another set states one. */
	| 'composition'
	/** The note's account is not the transaction's sender. */
	| 'account'
	/** A signer set or a key does not rebuild its stated address. */
	| 'address'
	/** `before` is not the alias set. */
	| 'before'
	/** The alias calls cannot apply to the alias set. */
	| 'calls'
	/** `after` does not follow from the alias set and the calls. */
	| 'after';

export class SignerChangeError extends Error {
	constructor(
		readonly reason: SignerChangeErrorReason,
		message: string,
	) {
		super(message);
		this.name = 'SignerChangeError';
	}
}

export type SignerChangeCall = {
	function: 'add' | 'remove';
	alias: string;
};

/** A composition note read from a transaction, with rules 1 and 2 checked. */
export interface CompositionNote {
	/** 1 for a note that lists keys in each set; 2 for one with a key input per member. */
	version: 1 | 2;
	account: string;
	/** The alias set before, as the note states it. */
	before: string[];
	/** The alias set after, as the note states it. */
	after: string[];
	/** The transaction's alias calls, in command order. */
	calls: SignerChangeCall[];
	signerSets: NoteEntry[];
	/** The set the calls remove. */
	removed: SignerSetEntry;
	/** The set the calls add. */
	added: SignerSetEntry;
}

/** A signer change checked against an alias set. */
export interface SignerChange {
	before: string[];
	after: string[];
	/** The set the change removes. */
	oldSet: SignerSetEntry;
	/** The set the change adds. */
	newSet: SignerSetEntry;
}

type TransactionInput = Pick<
	TransactionData,
	'commands' | 'inputs' | 'sender'
>;

type NoteVersion = CompositionNote['version'];

const NOTE_TYPES = new Set([
	'signer_change',
	'signer_key',
	'signer_set',
	'other_signer_set',
]);

// A version 2 key input.
interface KeyEntry {
	type: 'signer_key';
	address: string;
	publicKey: string;
}

// A member as its set input states it: by key in version 1, by address in version 2.
type StatedMember = { weight: number } & (
	{ publicKey: string } | { address: string }
);

type StatedSet =
	| (Omit<SignerSetEntry, 'members'> & {
			members: StatedMember[];
	  })
	| Extract<NoteEntry, { type: 'other_signer_set' }>;

// A version 2 set input.
type AddressedSet = Omit<SignerSetEntry, 'members'> & {
	members: { address: string; weight: number }[];
};

type StatedEntry = SignerChangeEntry | KeyEntry | StatedSet;

const sortedSet = (addresses: readonly string[]) =>
	[
		...new Set(
			addresses.map((a) => normalizeSuiAddress(a)),
		),
	].sort();

const sameSet = (
	a: readonly string[],
	b: readonly string[],
) => a.length === b.length && a.every((x, i) => x === b[i]);

// Fresh objects in a fixed field order, so extra fields never reach the text.
function entryText(
	entry: StatedEntry,
	version: NoteVersion,
): string {
	switch (entry.type) {
		case 'signer_change':
			return JSON.stringify({
				type: entry.type,
				version,
				account: entry.account,
				before: entry.before,
				after: entry.after,
			});
		case 'signer_key':
			return JSON.stringify({
				type: entry.type,
				version,
				address: entry.address,
				publicKey: entry.publicKey,
			});
		case 'signer_set':
			return JSON.stringify({
				type: entry.type,
				version,
				address: entry.address,
				threshold: entry.threshold,
				members: entry.members.map((m) =>
					'publicKey' in m
						? { publicKey: m.publicKey, weight: m.weight }
						: { address: m.address, weight: m.weight },
				),
			});
		case 'other_signer_set':
			return JSON.stringify({
				type: entry.type,
				version,
				address: entry.address,
			});
	}
}

export function parseKey(value: string): PublicKey {
	const key = publicKeyFromSuiBytes(value);
	if (key.flag() === SIGNATURE_SCHEME_TO_FLAG.MultiSig)
		throw new Error('A multisig key is a signer set');
	return key;
}

const multisigOf = (composition: Composition) =>
	MultiSigPublicKey.fromPublicKeys({
		threshold: composition.threshold,
		publicKeys: composition.members.map((m) => ({
			publicKey: parseKey(m.publicKey),
			weight: m.weight,
		})),
	});

function knownEntry(
	composition: Composition,
): SignerSetEntry {
	return {
		type: 'signer_set',
		address: multisigOf(composition).toSuiAddress(),
		threshold: composition.threshold,
		members: composition.members.map((m) => ({
			publicKey: parseKey(m.publicKey).toSuiPublicKey(),
			weight: m.weight,
		})),
	};
}

/** Version 2: the change, a key input per member of `removed` and `added`, then a set input per address in `before` ∪ `after`; each ascending, each a `tx.pure.string`. */
export function compositionNote({
	account,
	before,
	after,
	removed,
	added,
}: {
	account: string;
	before: readonly string[];
	after: readonly string[];
	removed: Composition;
	added: Composition;
}): string[] {
	const sets = [removed, added].map(knownEntry);
	const keys = new Map<string, string>();
	for (const set of sets)
		for (const { publicKey } of set.members)
			keys.set(
				parseKey(publicKey).toSuiAddress(),
				publicKey,
			);
	const change: SignerChangeEntry = {
		type: 'signer_change',
		account: normalizeSuiAddress(account),
		before: sortedSet(before),
		after: sortedSet(after),
	};
	return [
		entryText(change, 2),
		...[...keys.keys()].sort().map((address) =>
			entryText(
				{
					type: 'signer_key',
					address,
					publicKey: keys.get(address)!,
				},
				2,
			),
		),
		...sortedSet([...before, ...after]).map((address) => {
			const set = sets.find((s) => s.address === address);
			return entryText(
				set
					? {
							...set,
							members: set.members.map((m) => ({
								address: parseKey(
									m.publicKey,
								).toSuiAddress(),
								weight: m.weight,
							})),
						}
					: { type: 'other_signer_set', address },
				2,
			);
		}),
	];
}

export interface SignerChangeInput {
	account: string;
	/** The account's alias set, from a source the caller picks. */
	aliases: readonly string[];
	/** Address of the signer set the change replaces. */
	oldSet: string;
	newSet: Composition;
	/** Every composition the caller knows for the aliases. Must include the old set. */
	known: readonly Composition[];
	/** The chain identifier the expiration names. */
	chain: string;
	epoch: string | number | bigint;
}

/** `tx`'s sender is the account; adds an expiration that names the chain. */
export function buildSignerChange(
	tx: Transaction,
	input: SignerChangeInput,
) {
	const account = normalizeSuiAddress(input.account);
	const before = sortedSet(input.aliases);
	const oldSet = normalizeSuiAddress(input.oldSet);
	const newSet = knownEntry(input.newSet);

	if (!before.includes(oldSet))
		throw new Error(
			`${oldSet} is not in the alias set of ${account}`,
		);
	if (newSet.address === oldSet)
		throw new Error(
			'The new signer set equals the old one',
		);
	if (before.includes(newSet.address))
		throw new Error(
			`The new signer set ${newSet.address} is already in the alias set of ${account}`,
		);

	const calls: SignerChangeCall[] =
		before.length >= MAX_ALIASES
			? [
					{ function: 'remove', alias: oldSet },
					{ function: 'add', alias: newSet.address },
				]
			: [
					{ function: 'add', alias: newSet.address },
					{ function: 'remove', alias: oldSet },
				];
	const after = sortedSet([
		...before.filter((a) => a !== oldSet),
		newSet.address,
	]);

	const removed = input.known.find(
		(signer) => knownEntry(signer).address === oldSet,
	);
	if (!removed)
		throw new Error(
			`The composition of ${oldSet} is not known`,
		);

	for (const call of calls) {
		const build =
			call.function === 'add' ? buildAdd : buildRemove;
		build(tx, { account, alias: call.alias });
	}
	for (const text of compositionNote({
		account,
		before,
		after,
		removed,
		added: input.newSet,
	}))
		tx.pure.string(text);

	// What `@mysten/sui` sets when it resolves one: the node accepts at most two epochs.
	const epoch = BigInt(input.epoch);
	tx.setExpiration({
		ValidDuring: {
			minEpoch: String(epoch),
			maxEpoch: String(epoch + 1n),
			minTimestamp: null,
			maxTimestamp: null,
			chain: input.chain,
			nonce: Math.floor(Math.random() * 2 ** 32),
		},
	});
}

// The text of a pure input whose JSON names a note type, or null.
function noteText(
	inputs: TransactionData['inputs'],
	index: number,
): string | null {
	const text = decodePure(
		inputs,
		{ $kind: 'Input', Input: index, type: 'pure' },
		bcs.string(),
	);
	if (text === null) return null;
	try {
		const json: unknown = JSON.parse(text);
		return json !== null &&
			typeof json === 'object' &&
			NOTE_TYPES.has(
				(json as { type?: unknown }).type as string,
			)
			? text
			: null;
	} catch {
		return null;
	}
}

function notCanonical(text: string): never {
	throw new SignerChangeError(
		'not_canonical',
		`Note input is not canonical: ${text.slice(0, 200)}`,
	);
}

// The entry the text states and its version, or throws when the builder would not write exactly this text.
function parseEntry(text: string): {
	version: NoteVersion;
	entry: StatedEntry;
} {
	let version: NoteVersion;
	let entry: StatedEntry;
	try {
		const json = JSON.parse(text) as Record<
			string,
			unknown
		>;
		const stated = json.version;
		if (stated !== 1 && stated !== 2) notCanonical(text);
		version = stated;
		const address = (value: unknown) => {
			if (
				typeof value !== 'string' ||
				!isValidSuiAddress(value)
			)
				notCanonical(text);
			return normalizeSuiAddress(value);
		};
		const addresses = (value: unknown) => {
			if (!Array.isArray(value)) notCanonical(text);
			return sortedSet(value.map(address));
		};
		const integer = (value: unknown) => {
			if (!Number.isSafeInteger(value)) notCanonical(text);
			return value as number;
		};
		const key = (value: unknown) => {
			if (typeof value !== 'string') notCanonical(text);
			return parseKey(value).toSuiPublicKey();
		};
		switch (json.type) {
			case 'signer_change':
				entry = {
					type: 'signer_change',
					account: address(json.account),
					before: addresses(json.before),
					after: addresses(json.after),
				};
				break;
			case 'signer_key':
				if (stated !== 2) notCanonical(text);
				entry = {
					type: 'signer_key',
					address: address(json.address),
					publicKey: key(json.publicKey),
				};
				break;
			case 'signer_set':
				if (!Array.isArray(json.members))
					notCanonical(text);
				entry = {
					type: 'signer_set',
					address: address(json.address),
					threshold: integer(json.threshold),
					members: json.members.map(
						(m: {
							publicKey?: unknown;
							address?: unknown;
							weight?: unknown;
						}) =>
							stated === 1
								? {
										publicKey: key(m?.publicKey),
										weight: integer(m?.weight),
									}
								: {
										address: address(m?.address),
										weight: integer(m?.weight),
									},
					),
				};
				break;
			default:
				entry = {
					type: 'other_signer_set',
					address: address(json.address),
				};
		}
	} catch (error) {
		if (error instanceof SignerChangeError) throw error;
		notCanonical(text);
	}
	if (entryText(entry, version) !== text)
		notCanonical(text);
	return { version, entry };
}

function objectIdOf(
	input: TransactionData['inputs'][number] | undefined,
): string | null {
	const id =
		input?.UnresolvedObject?.objectId ??
		input?.Object?.ImmOrOwnedObject?.objectId ??
		input?.Object?.SharedObject?.objectId ??
		input?.Object?.Receiving?.objectId;
	return id ? normalizeSuiAddress(id) : null;
}

/** Null without alias calls or a note input of either version; throws a `SignerChangeError` for a malformed change or one failing rule 1 (the account is the sender) or 2 (each set and key rebuilds its address). */
export function readCompositionNote(
	transaction: TransactionInput,
): CompositionNote | null {
	const { commands, inputs } = transaction;
	const aliasCalls = findAliasCalls(transaction);
	if (aliasCalls.length === 0) return null;

	const used = usedInputs(commands);
	const texts: string[] = [];
	const extra: number[] = [];
	inputs.forEach((_, index) => {
		if (used.has(index)) return;
		const text = noteText(inputs, index);
		if (text === null) extra.push(index);
		else texts.push(text);
	});
	if (texts.length === 0) return null;

	const parsed = texts.map(parseEntry);
	if (extra.length > 0)
		throw new SignerChangeError(
			'extra_input',
			`Inputs ${extra.join(', ')} are used by no command and are not note inputs`,
		);

	const { version } = parsed[0];
	if (parsed.some((p) => p.version !== version))
		throw new SignerChangeError(
			'entries',
			'The note mixes versions',
		);
	const [change, ...rest] = parsed.map((p) => p.entry);
	if (change.type !== 'signer_change')
		throw new SignerChangeError(
			'entries',
			'The first note input is not the signer change',
		);
	const keys: KeyEntry[] = [];
	for (const entry of rest) {
		if (entry.type !== 'signer_key') break;
		keys.push(entry);
	}
	const stated = rest.slice(keys.length);
	if (stated.some((e) => e.type === 'signer_change'))
		throw new SignerChangeError(
			'entries',
			'The note has more than one signer change',
		);
	const sets = stated.filter(
		(e): e is StatedSet =>
			e.type === 'signer_set' ||
			e.type === 'other_signer_set',
	);
	if (sets.length !== stated.length)
		throw new SignerChangeError(
			'entries',
			'A key input comes after a set input',
		);
	if (
		!sameSet(
			sets.map((e) => e.address),
			sortedSet([...change.before, ...change.after]),
		)
	)
		throw new SignerChangeError(
			'entries',
			'The note does not hold exactly one input per address in before and after, in order',
		);

	if (
		!transaction.sender ||
		normalizeSuiAddress(transaction.sender) !==
			change.account
	)
		throw new SignerChangeError(
			'account',
			`The note's account ${change.account} is not the sender`,
		);

	if (commands.length !== aliasCalls.length)
		throw new SignerChangeError(
			'commands',
			'The transaction has commands other than alias calls',
		);
	const aliasesObject = deriveAliasesObjectId(
		change.account,
	);
	const calls: SignerChangeCall[] = [];
	for (const [index, call] of aliasCalls.entries()) {
		const command = commands[index]?.MoveCall;
		const argument = command?.arguments[0];
		if (
			(call.function !== 'add' &&
				call.function !== 'remove') ||
			call.aliases?.length !== 1 ||
			command?.arguments.length !== 2 ||
			command.typeArguments.length !== 0 ||
			argument?.$kind !== 'Input' ||
			objectIdOf(inputs[argument.Input]) !== aliasesObject
		)
			throw new SignerChangeError(
				'commands',
				`Command ${index} is not an add or remove on the account's alias set`,
			);
		calls.push({
			function: call.function,
			alias: call.aliases[0],
		});
	}
	const added = calls.filter((c) => c.function === 'add');
	const removed = calls.filter(
		(c) => c.function === 'remove',
	);
	if (
		removed.length !== 1 ||
		added.length !== 1 ||
		added[0].alias === removed[0].alias
	)
		throw new SignerChangeError(
			'commands',
			'The commands are not one add and one remove',
		);

	const entryOf = (address: string) =>
		sets.find((e) => e.address === address);
	const removedSet = entryOf(removed[0].alias);
	if (removedSet?.type !== 'signer_set')
		throw new SignerChangeError(
			'composition',
			`The note does not hold the composition of the removed set ${removed[0].alias}`,
		);
	const addedSet = entryOf(added[0].alias);
	if (addedSet?.type !== 'signer_set')
		throw new SignerChangeError(
			'composition',
			`The note does not hold the composition of the added set ${added[0].alias}`,
		);
	const other =
		version === 2 &&
		sets.find(
			(e) =>
				e.type === 'signer_set' &&
				e !== removedSet &&
				e !== addedSet,
		);
	if (other)
		throw new SignerChangeError(
			'composition',
			`The note holds the composition of ${other.address}, which the change neither removes nor adds`,
		);

	// parseEntry reads version 1 members by key and version 2 members by address.
	let removedEntry: SignerSetEntry;
	let addedEntry: SignerSetEntry;
	let signerSets: NoteEntry[];
	if (version === 1) {
		removedEntry = removedSet as SignerSetEntry;
		addedEntry = addedSet as SignerSetEntry;
		signerSets = sets as NoteEntry[];
	} else {
		for (const key of keys)
			if (
				parseKey(key.publicKey).toSuiAddress() !==
				key.address
			)
				throw new SignerChangeError(
					'address',
					`The key stated for ${key.address} does not rebuild that address`,
				);
		const keyOf = new Map(
			keys.map((k) => [k.address, k.publicKey]),
		);
		const resolved = (
			set: AddressedSet,
		): SignerSetEntry => ({
			...set,
			members: set.members.map(({ address, weight }) => {
				const publicKey = keyOf.get(address);
				if (!publicKey)
					throw new SignerChangeError(
						'entries',
						`Member ${address} of ${set.address} has no key input`,
					);
				return { publicKey, weight };
			}),
		});
		const stated = [removedSet, addedSet] as AddressedSet[];
		removedEntry = resolved(stated[0]);
		addedEntry = resolved(stated[1]);
		if (
			!sameSet(
				keys.map((k) => k.address),
				sortedSet(
					stated.flatMap((set) =>
						set.members.map((m) => m.address),
					),
				),
			)
		)
			throw new SignerChangeError(
				'entries',
				'The key inputs are not the members of the removed and added sets, once each, in order',
			);
		// Other sets were refused above, so the rest have no details.
		signerSets = sets.map((e) =>
			e.type === 'other_signer_set'
				? e
				: e === removedSet
					? removedEntry
					: addedEntry,
		);
	}

	for (const entry of signerSets) {
		if (entry.type === 'other_signer_set') continue;
		let address: string | null;
		try {
			address = multisigOf(entry).toSuiAddress();
		} catch {
			address = null;
		}
		if (address !== entry.address)
			throw new SignerChangeError(
				'address',
				`The signer set stated for ${entry.address} does not rebuild that address`,
			);
	}

	return {
		version,
		account: change.account,
		before: change.before,
		after: change.after,
		calls,
		signerSets,
		removed: removedEntry,
		added: addedEntry,
	};
}

/** Throws a `SignerChangeError`. `aliases` come from a node or, once executed, the note's own `before`. */
export function checkSignerChange(
	transaction: TransactionInput,
	aliases: readonly string[],
): SignerChange {
	const note = readCompositionNote(transaction);
	if (!note)
		throw new SignerChangeError(
			'no_note',
			'The transaction carries no composition note',
		);

	const before = sortedSet(aliases);
	if (!sameSet(before, note.before))
		throw new SignerChangeError(
			'before',
			"The note's before is not the alias set",
		);

	const set = new Set(before);
	for (const call of note.calls) {
		if (call.function === 'add') {
			if (set.has(call.alias) || set.size >= MAX_ALIASES)
				throw new SignerChangeError(
					'calls',
					`Cannot add ${call.alias} to the alias set`,
				);
			set.add(call.alias);
		} else {
			if (!set.has(call.alias) || set.size === 1)
				throw new SignerChangeError(
					'calls',
					`Cannot remove ${call.alias} from the alias set`,
				);
			set.delete(call.alias);
		}
	}
	const after = sortedSet([...set]);
	if (!sameSet(after, note.after))
		throw new SignerChangeError(
			'after',
			"The note's after does not follow from the alias set and the calls",
		);

	return {
		before,
		after,
		oldSet: note.removed,
		newSet: note.added,
	};
}

/** The public keys of the old set that are also in the new set. */
export function signersWhoStay(
	oldSet: SignerSetEntry,
	newSet: SignerSetEntry,
): string[] {
	const kept = new Set(
		newSet.members.map((m) => m.publicKey),
	);
	return oldSet.members
		.map((m) => m.publicKey)
		.filter((k) => kept.has(k));
}

/** The new set's weight of its members in `keys` (keys that signed), whether they stay or are new. */
export function proofWeight(
	newSet: SignerSetEntry,
	keys: readonly string[],
): number {
	const listed = new Set(keys);
	return newSet.members
		.filter((m) => listed.has(m.publicKey))
		.reduce((sum, m) => sum + m.weight, 0);
}

/** Whether the new set's signers meet its threshold, and its members that have not signed, in order. */
export function signerChangeProof(
	{ newSet }: Pick<SignerChange, 'newSet'>,
	signedKeys: readonly string[],
): { met: boolean; notSigned: string[] } {
	const signed = new Set(signedKeys);
	return {
		met:
			proofWeight(newSet, signedKeys) >= newSet.threshold,
		notSigned: newSet.members
			.map((m) => m.publicKey)
			.filter((k) => !signed.has(k)),
	};
}

export function namedChain(
	transaction: Pick<TransactionData, 'expiration'>,
): string | null {
	const { expiration } = transaction;
	if (!expiration) return null;
	if (expiration.ValidDuring)
		return expiration.ValidDuring.chain;
	if (expiration.Validity) return expiration.Validity.chain;
	return null;
}
