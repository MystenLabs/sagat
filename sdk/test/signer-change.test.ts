// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { bcs } from '@mysten/sui/bcs';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MLDSA65Keypair } from '@mysten/sui/keypairs/mldsa65';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import {
	Inputs,
	Transaction,
	type Argument,
} from '@mysten/sui/transactions';
import {
	fromBase64,
	normalizeSuiAddress,
	toBase58,
} from '@mysten/sui/utils';
import { publicKeyFromSuiBytes } from '@mysten/sui/verify';
import { describe, expect, test } from 'bun:test';

import { decodePure } from '../src/aliases.js';
import {
	buildAdd,
	buildRemove,
	buildSignerChange,
	checkSignerChange,
	compositionNote,
	deriveAliasesObjectId,
	findAliasCalls,
	MAX_ALIASES,
	namedChain,
	proofWeight,
	readCompositionNote,
	SignerChangeError,
	signerChangeProof,
	signersWhoStay,
	type Composition,
	type SignerSetEntry,
} from '../src/index.js';
import type {
	SignerChangeErrorReason,
	SignerChangeInput,
} from '../src/signer-change.js';
import { v1Note } from './v1-note.js';

// Fixed seeds, so the shape snapshots are stable.
const seed = (n: number) => new Uint8Array(32).fill(n);
const [k1, k2, k3, k4, k5] = [1, 2, 3, 4, 5].map((n) =>
	Ed25519Keypair.fromSecretKey(seed(n))
		.getPublicKey()
		.toSuiPublicKey(),
);

const composition = (
	threshold: number,
	members: [string, number][],
): Composition => ({
	threshold,
	members: members.map(([publicKey, weight]) => ({
		publicKey,
		weight,
	})),
});

const addressOf = (c: Composition) =>
	MultiSigPublicKey.fromPublicKeys({
		threshold: c.threshold,
		publicKeys: c.members.map((m) => ({
			publicKey: publicKeyFromSuiBytes(m.publicKey),
			weight: m.weight,
		})),
	}).toSuiAddress();

const entryOf = (c: Composition): SignerSetEntry => ({
	type: 'signer_set',
	address: addressOf(c),
	threshold: c.threshold,
	members: c.members.map((m) => ({ ...m })),
});

// S1 is the account's original set; S2 replaces k3 with k4 at new weights.
const S1 = composition(2, [
	[k1, 1],
	[k2, 1],
	[k3, 1],
]);
const S2 = composition(3, [
	[k1, 2],
	[k2, 1],
	[k4, 1],
]);
const S3 = composition(3, [
	[k1, 1],
	[k2, 1],
	[k3, 1],
]);
const A = addressOf(S1);
const K = Ed25519Keypair.fromSecretKey(seed(6));
const U = Ed25519Keypair.fromSecretKey(
	seed(7),
).toSuiAddress();
const chain = toBase58(new Uint8Array(32).fill(7));

// A transaction of A's, ready to build offline.
function accountTransaction(sender = A) {
	const tx = new Transaction();
	tx.setSender(sender);
	tx.setGasPrice(1000);
	tx.setGasBudget(10_000_000);
	tx.setGasPayment([
		{
			objectId: normalizeSuiAddress('0x99'),
			version: '1',
			digest: toBase58(new Uint8Array(32).fill(1)),
		},
	]);
	tx.object(
		Inputs.SharedObjectRef({
			objectId: deriveAliasesObjectId(A),
			initialSharedVersion: 1,
			mutable: true,
		}),
	);
	return tx;
}

const change = (
	input: Partial<SignerChangeInput> = {},
	sender = A,
) => {
	const tx = accountTransaction(sender);
	buildSignerChange(tx, {
		account: A,
		aliases: [A],
		oldSet: A,
		newSet: S2,
		known: [S1],
		chain,
		epoch: 5,
		...input,
	});
	return tx;
};

const fromBytes = async (tx: Transaction) =>
	Transaction.from(
		await tx.build({ restrictedMoveCalls: [] }),
	).getData();

// A transaction with A's alias calls and the given note texts.
function handWritten(
	calls: ['add' | 'remove', string][],
	texts: string[],
) {
	const tx = accountTransaction();
	for (const [fn, alias] of calls)
		(fn === 'add' ? buildAdd : buildRemove)(tx, {
			account: A,
			alias,
		});
	for (const text of texts) tx.pure.string(text);
	return tx;
}

function expectReason(
	run: () => unknown,
	reason: SignerChangeErrorReason,
) {
	let error: unknown;
	try {
		run();
	} catch (e) {
		error = e;
	}
	expect(error).toBeInstanceOf(SignerChangeError);
	expect((error as SignerChangeError).reason).toBe(reason);
}

describe('buildSignerChange', () => {
	test('adds the new set before removing the old one, with an expiration that names the chain', () => {
		const data = change().getData();

		expect(findAliasCalls(data)).toEqual([
			{ function: 'add', aliases: [addressOf(S2)] },
			{ function: 'remove', aliases: [A] },
		]);
		expect(data.expiration?.ValidDuring).toMatchObject({
			minEpoch: '5',
			maxEpoch: '6',
			chain,
		});
		expect(namedChain(data)).toBe(chain);
	});

	test('removes first when the alias set is full', () => {
		const fillers = Array.from(
			{ length: MAX_ALIASES - 1 },
			() => new Ed25519Keypair().toSuiAddress(),
		);

		expect(
			findAliasCalls(
				change({ aliases: [A, ...fillers] }).getData(),
			),
		).toEqual([
			{ function: 'remove', aliases: [A] },
			{ function: 'add', aliases: [addressOf(S2)] },
		]);
	});

	test('refuses a new set that is already an alias', () => {
		expect(() =>
			change({ aliases: [A, addressOf(S2)] }),
		).toThrow(/already in the alias set/);
	});

	test('refuses an old set outside the alias set, a new set equal to the old, and an old set it cannot describe', () => {
		expect(() => change({ oldSet: U })).toThrow(
			/not in the alias set/,
		);
		expect(() => change({ newSet: S1 })).toThrow(
			/equals the old one/,
		);
		expect(() => change({ known: [] })).toThrow(
			/is not known/,
		);
	});
});

describe('composition note', () => {
	test('round-trips through build and Transaction.from', async () => {
		const aliases = [A, K.toSuiAddress(), U];
		const tx = change({ aliases });
		const data = await fromBytes(tx);
		const after = [
			K.toSuiAddress(),
			U,
			addressOf(S2),
		].sort();

		const texts = compositionNote({
			account: A,
			before: aliases,
			after,
			removed: S1,
			added: S2,
		});
		expect(
			data.inputs
				.slice(-texts.length)
				.map((i) =>
					bcs.string().parse(fromBase64(i.Pure!.bytes)),
				),
		).toEqual(texts);

		const note = readCompositionNote(data);
		expect(note).toEqual({
			version: 2,
			account: A,
			before: [...aliases].sort(),
			after,
			calls: [
				{ function: 'add', alias: addressOf(S2) },
				{ function: 'remove', alias: A },
			],
			signerSets: [...aliases, addressOf(S2)]
				.sort()
				.map((address) =>
					address === A
						? entryOf(S1)
						: address === addressOf(S2)
							? entryOf(S2)
							: {
									type: 'other_signer_set',
									address,
								},
				),
			removed: entryOf(S1),
			added: entryOf(S2),
		});

		const checked = checkSignerChange(data, aliases);
		expect(checked.oldSet).toEqual(entryOf(S1));
		expect(checked.newSet).toEqual(entryOf(S2));
		expect(checked.after).toEqual(after);
	});

	test('a transaction without a note has none', () => {
		expect(
			readCompositionNote(
				handWritten([['add', addressOf(S2)]], []).getData(),
			),
		).toBeNull();
		expect(
			readCompositionNote(new Transaction().getData()),
		).toBeNull();
	});

	test('refuses a note whose account is not the sender', () => {
		expectReason(
			() =>
				readCompositionNote(
					change({}, addressOf(S3)).getData(),
				),
			'account',
		);
	});

	test('refuses a signer set that does not rebuild its address', () => {
		const texts = compositionNote({
			account: A,
			before: [A],
			after: [addressOf(S2)],
			removed: S1,
			added: S2,
		}).map((text) =>
			text.includes(addressOf(S2)) &&
			text.includes('signer_set')
				? text.replace('"threshold":3', '"threshold":2')
				: text,
		);
		expectReason(
			() =>
				readCompositionNote(
					handWritten(
						[
							['add', addressOf(S2)],
							['remove', A],
						],
						texts,
					).getData(),
				),
			'address',
		);
	});

	test('refuses an after that does not follow from the calls', () => {
		const tx = handWritten(
			[
				['add', addressOf(S2)],
				['remove', A],
			],
			compositionNote({
				account: A,
				before: [A],
				after: [A, addressOf(S2)],
				removed: S1,
				added: S2,
			}),
		);
		expectReason(
			() => checkSignerChange(tx.getData(), [A]),
			'after',
		);
	});

	test('refuses a stale before', () => {
		expectReason(
			() =>
				checkSignerChange(change().getData(), [
					A,
					K.toSuiAddress(),
				]),
			'before',
		);
	});

	test('refuses a note input that is not canonical', () => {
		const [first, ...rest] = compositionNote({
			account: A,
			before: [A],
			after: [addressOf(S2)],
			removed: S1,
			added: S2,
		});
		const calls: ['add' | 'remove', string][] = [
			['add', addressOf(S2)],
			['remove', A],
		];
		const reordered = first.replace(
			'"type":"signer_change","version":2',
			'"version":2,"type":"signer_change"',
		);
		const extra = first.replace('}', ',"label":"Ops"}');

		for (const text of [reordered, extra])
			expectReason(
				() =>
					readCompositionNote(
						handWritten(calls, [text, ...rest]).getData(),
					),
				'not_canonical',
			);
	});

	test('refuses a note on a change that adds no set', () => {
		const aliases = [A, addressOf(S2)];
		const tx = handWritten(
			[['remove', A]],
			compositionNote({
				account: A,
				before: aliases,
				after: [addressOf(S2)],
				removed: S1,
				added: S2,
			}),
		);
		expectReason(
			() => readCompositionNote(tx.getData()),
			'commands',
		);
	});

	test('refuses a note that does not hold the composition of the removed or the added set', () => {
		const calls: ['add' | 'remove', string][] = [
			['add', addressOf(S2)],
			['remove', A],
		];
		// S3 is neither set, so the removed or the added set is written as other.
		for (const [removed, added] of [
			[S3, S2],
			[S1, S3],
		])
			expectReason(
				() =>
					readCompositionNote(
						handWritten(
							calls,
							compositionNote({
								account: A,
								before: [A],
								after: [addressOf(S2)],
								removed,
								added,
							}),
						).getData(),
					),
				'composition',
			);
	});

	test('refuses another command next to the alias calls', () => {
		const tx = change();
		const [coin] = tx.splitCoins(tx.gas, [1]);
		tx.transferObjects([coin], U);

		expectReason(
			() => readCompositionNote(tx.getData()),
			'commands',
		);
	});
});

describe('note versions', () => {
	const calls: ['add' | 'remove', string][] = [
		['add', addressOf(S2)],
		['remove', A],
	];
	const read = (texts: string[]) =>
		readCompositionNote(
			handWritten(calls, texts).getData(),
		);
	const note = {
		account: A,
		before: [A],
		after: [addressOf(S2)],
	};
	// The change, the keys of k1 to k4, then the set inputs.
	const [change, ...rest] = compositionNote({
		...note,
		removed: S1,
		added: S2,
	});
	const keys = rest.slice(0, 4);
	const sets = rest.slice(4);
	const keyText = (
		publicKey: string,
		address = publicKeyFromSuiBytes(
			publicKey,
		).toSuiAddress(),
	) =>
		JSON.stringify({
			type: 'signer_key',
			version: 2,
			address,
			publicKey,
		});

	test('a version 1 note reads as the same change as version 2, but for its version', () => {
		const v1 = read(v1Note({ ...note, known: [S1, S2] }));
		const v2 = read([change, ...rest]);

		expect(v1?.version).toBe(1);
		expect(v2?.version).toBe(2);
		expect({ ...v1, version: 2 }).toEqual(v2!);
	});

	test('refuses a note that mixes versions', () => {
		const [v1Change] = v1Note({ ...note, known: [S1, S2] });
		expectReason(
			() => read([v1Change, ...rest]),
			'entries',
		);
	});

	test('refuses key inputs that are not the removed and added sets’ members, once each, in order, before the set inputs', () => {
		for (const texts of [
			// A member with no key input.
			[change, ...keys.slice(1), ...sets],
			[change, ...[...keys, keyText(k5)].sort(), ...sets],
			[change, keys[0], ...keys, ...sets],
			[change, keys[1], keys[0], ...keys.slice(2), ...sets],
			[change, ...keys.slice(1), ...sets, keys[0]],
		])
			expectReason(() => read(texts), 'entries');
	});

	test('refuses a key input whose address is not its key’s, and a multisig key', () => {
		const misaddressed = keys.map((text) =>
			text.includes(k1) ? keyText(k1, U) : text,
		);
		expectReason(
			() => read([change, ...misaddressed, ...sets]),
			'address',
		);

		const multisig = MultiSigPublicKey.fromPublicKeys({
			threshold: 1,
			publicKeys: [
				{ publicKey: publicKeyFromSuiBytes(k1), weight: 1 },
			],
		});
		expectReason(
			() =>
				read([
					change,
					...keys,
					keyText(
						multisig.toSuiPublicKey(),
						multisig.toSuiAddress(),
					),
					...sets,
				]),
			'not_canonical',
		);
	});

	test('refuses a version 2 note that states in full a set the change neither removes nor adds', () => {
		const X = addressOf(S3);
		const full = JSON.stringify({
			type: 'signer_set',
			version: 2,
			address: X,
			threshold: S3.threshold,
			members: S3.members.map((m) => ({
				address: publicKeyFromSuiBytes(
					m.publicKey,
				).toSuiAddress(),
				weight: m.weight,
			})),
		});
		const texts = compositionNote({
			account: A,
			before: [A, X],
			after: [X, addressOf(S2)],
			removed: S1,
			added: S2,
		}).map((text) =>
			text.includes('other_signer_set') ? full : text,
		);
		expectReason(() => read(texts), 'composition');
	});
});

describe('transaction shapes', () => {
	// S4 is S1 with k4 for k3; S5 is S4 with k5 for k2.
	const S4 = composition(2, [
		[k1, 1],
		[k2, 1],
		[k4, 1],
	]);
	const S5 = composition(2, [
		[k1, 1],
		[k4, 1],
		[k5, 1],
	]);
	const short = (address: string) =>
		normalizeSuiAddress(address).replace(
			/^0x0+(?=.)/,
			'0x',
		);
	const argument = (a: Argument) =>
		a.$kind === 'Input' ? `Input ${a.Input}` : a.$kind;

	// The built transaction as text; the expiration's nonce is random, so it is left out.
	async function shape(tx: Transaction) {
		const data = await fromBytes(tx);
		const { nonce: _, ...expiration } =
			data.expiration?.ValidDuring ?? {};
		return [
			`sender: ${data.sender}`,
			`expiration: ${JSON.stringify(expiration)}`,
			'commands:',
			...data.commands.map((command, i) => {
				const call = command.MoveCall!;
				return `  ${i}: MoveCall ${short(call.package)}::${call.module}::${call.function}(${call.arguments.map(argument).join(', ')})`;
			}),
			'inputs:',
			...data.inputs.map((input, i) => {
				if (input.Object)
					return `  ${i}: object ${input.Object.SharedObject!.objectId}`;
				const at = { $kind: 'Input', Input: i } as const;
				const address = decodePure(
					data.inputs,
					at,
					bcs.Address,
				);
				return `  ${i}: ${address ? `address ${address}` : decodePure(data.inputs, at, bcs.string())}`;
			}),
		].join('\n');
	}

	test('the first change of a 2-of-3 pod, replacing one signer', async () => {
		expect(
			await shape(change({ newSet: S4 })),
		).toMatchSnapshot();
	});

	test('a later change, next to an unknown alias and a known set it neither removes nor adds', async () => {
		expect(
			await shape(
				change({
					aliases: [A, U, addressOf(S4)],
					oldSet: addressOf(S4),
					newSet: S5,
					known: [S1, S4],
				}),
			),
		).toMatchSnapshot();
	});

	test('a change on a full alias set removes first', async () => {
		const fillers = Array.from(
			{ length: MAX_ALIASES - 1 },
			(_, i) =>
				Ed25519Keypair.fromSecretKey(
					seed(20 + i),
				).toSuiAddress(),
		);
		expect(
			await shape(
				change({ aliases: [A, ...fillers], newSet: S4 }),
			),
		).toMatchSnapshot();
	});

	test('what earlier changes carry: the first change with a version 1 note', async () => {
		const tx = handWritten(
			[
				['add', addressOf(S4)],
				['remove', A],
			],
			v1Note({
				account: A,
				before: [A],
				after: [addressOf(S4)],
				known: [S1, S4],
			}),
		);
		tx.setExpiration(
			change({ newSet: S4 }).getData().expiration,
		);
		expect(await shape(tx)).toMatchSnapshot();
	});

	test('an ML-DSA-65 key replacing one Ed25519 signer', async () => {
		const m1 = MLDSA65Keypair.fromSecretKey(seed(30))
			.getPublicKey()
			.toSuiPublicKey();
		expect(
			await shape(
				change({
					newSet: composition(2, [
						[k1, 1],
						[k2, 1],
						[m1, 1],
					]),
				}),
			),
		).toMatchSnapshot();
	});
});

describe('signers who stay and the proof', () => {
	const old = entryOf(S1);
	const next = entryOf(S2);

	test('signers who stay are the old keys in the new set, and the proof counts the new set’s members at their new weights, staying or new, not a removed signer', () => {
		expect(signersWhoStay(old, next)).toEqual([k1, k2]);
		expect(proofWeight(next, [k1, k3, k4, k5])).toBe(3);
	});

	test('the proof names the new set’s members that have not signed, new signers too, and is met at the new threshold', () => {
		const toS2 = { newSet: next };
		// One below S2's threshold of 3.
		expect(signerChangeProof(toS2, [k1, k3])).toEqual({
			met: false,
			notSigned: [k2, k4],
		});
		expect(signerChangeProof(toS2, [k1, k4])).toEqual({
			met: true,
			notSigned: [k2],
		});
	});
});
