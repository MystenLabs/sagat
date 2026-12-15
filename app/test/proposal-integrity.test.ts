// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { toBase58, toBase64 } from '@mysten/sui/utils';
import { expect, test } from 'vitest';

import { type AliasRead } from '../src/lib/alias-set';
import { signerChangeIn } from '../src/lib/change-signers';
import {
	actingOnly,
	checkActingSets,
	checkedSignerSets,
	checkProposalIntegrity,
	checkSignerOnNetwork,
	podActing,
	rebuildAccount,
	shownActingSets,
	signerSetRemoved,
	type NodeFacts,
	type ShownPod,
} from '../src/lib/proposal-integrity';
import { toProposalCardInput } from '../src/lib/proposalUtils';
import { v1Proposal } from './proposal';
import { listedSet, signerSet } from './signer-set';
import {
	digestOf,
	signerChange,
	transfer,
} from './transactions';

function oneOfTwoAccount() {
	const keys = [new Ed25519Keypair(), new Ed25519Keypair()];
	const multisig = signerSet(keys);
	return { keys, address: multisig.address, multisig };
}

test('refuses a wallet that is not one of the signers', async () => {
	const { address, multisig } = oneOfTwoAccount();

	const transactionBytes = await transfer(
		undefined,
		address,
	);
	const digest = digestOf(transactionBytes);

	expect(
		checkProposalIntegrity(
			{
				transactionBytes,
				digest,
				accountAddress: address,
				signerSets: [listedSet(multisig)],
				notActingSets: [],
			},
			{
				pod: { address, signerSets: [listed(multisig)] },
				openedDigest: digest,
				signerAddress: new Ed25519Keypair().toSuiAddress(),
			},
		),
	).toBe('notSigner');
});

test('lets a key a checked signer change adds sign the change, and refuses a key in neither set', async () => {
	const keys = [new Ed25519Keypair(), new Ed25519Keypair()];
	const multisig = signerSet(keys, 2);
	const added = new Ed25519Keypair();
	const setOf = (signers: Ed25519Keypair[]) => ({
		threshold: 2,
		members: signers.map((key) => ({
			publicKey: key.getPublicKey().toSuiPublicKey(),
			weight: 1,
		})),
	});
	// Replaces the second key with `added`.
	const { pod, bytes: transactionBytes } =
		await signerChange(
			setOf(keys),
			setOf([keys[0], added]),
		);
	const digest = digestOf(transactionBytes);
	const newSet =
		signerChangeIn(transactionBytes, [pod])?.newSet ?? null;
	const node: NodeFacts = {
		aliases: { kind: 'read', aliases: [pod] },
		chain: null,
	};
	const sign = (
		signer: Ed25519Keypair,
		set: typeof newSet,
	) => [
		checkProposalIntegrity(
			{
				transactionBytes,
				digest,
				accountAddress: pod,
				signerSets: [listedSet(multisig)],
				notActingSets: [],
			},
			{
				pod: null,
				openedDigest: digest,
				signerAddress: signer.toSuiAddress(),
				newSet: set,
			},
		),
		checkSignerOnNetwork({
			shown: [multisig],
			signerAddress: signer.toSuiAddress(),
			namedChain: null,
			node,
			newSet: set,
		}),
	];

	expect(sign(added, newSet)).toEqual([null, null]);
	expect(sign(new Ed25519Keypair(), newSet)).toEqual([
		'notSigner',
		'notActing',
	]);
	// Without a checked change, the key is no signer.
	expect(sign(added, null)).toEqual([
		'notSigner',
		'notActing',
	]);
});

test('on a pod’s second change, a key it adds signs without a pod once the original set is listed, and not without it', async () => {
	const [a, b, c] = [
		new Ed25519Keypair(),
		new Ed25519Keypair(),
		new Ed25519Keypair(),
	];
	const added = new Ed25519Keypair();
	const original = signerSet([a, b], 2);
	// The set the first change left acting, which the second replaces.
	const current = signerSet([a, c], 2);
	const setOf = (signers: Ed25519Keypair[]) => ({
		threshold: 2,
		members: signers.map((key) => ({
			publicKey: key.getPublicKey().toSuiPublicKey(),
			weight: 1,
		})),
	});
	const { bytes: transactionBytes } = await signerChange(
		setOf([a, c]),
		setOf([a, added]),
		[],
		original.address,
	);
	const digest = digestOf(transactionBytes);
	const newSet =
		signerChangeIn(transactionBytes, [current.address])
			?.newSet ?? null;
	const sign = (
		signer: Ed25519Keypair,
		notActingSets: ReturnType<typeof listedSet>[],
	) =>
		checkProposalIntegrity(
			{
				transactionBytes,
				digest,
				accountAddress: original.address,
				signerSets: [
					listedSet({ ...current, original: false }),
				],
				notActingSets,
			},
			{
				pod: null,
				openedDigest: digest,
				signerAddress: signer.toSuiAddress(),
				newSet,
			},
		);
	const listedOriginal = [
		listedSet({ ...original, acting: false }),
	];

	expect(newSet).not.toBeNull();
	expect(sign(added, listedOriginal)).toBeNull();
	expect(sign(new Ed25519Keypair(), listedOriginal)).toBe(
		'notSigner',
	);
	// Without the original set, nothing rebuilds the address.
	expect(sign(added, [])).toBe('signers');
});

test("refuses bytes that don't decode as a transaction", () => {
	const { keys, address, multisig } = oneOfTwoAccount();
	const transactionBytes = toBase64(
		new Uint8Array([1, 2, 3]),
	);

	expect(
		checkProposalIntegrity(
			{
				transactionBytes,
				digest: toBase58(new Uint8Array(32)),
				accountAddress: address,
				signerSets: [listedSet(multisig)],
				notActingSets: [],
			},
			{
				pod: { address, signerSets: [listed(multisig)] },
				openedDigest: toBase58(new Uint8Array(32)),
				signerAddress: keys[0].toSuiAddress(),
			},
		),
	).toBe('unreadable');
});

test('a pod that never changed passes both rules as one check', () => {
	const { address, multisig } = oneOfTwoAccount();

	expect(rebuildAccount(multisig, address)).toBe(address);
	expect(
		checkActingSets([multisig], {
			kind: 'read',
			aliases: [address],
		}),
	).toEqual({
		kind: 'checked',
		acting: [{ set: multisig, address }],
		refused: [],
		unidentified: [],
	});
});

test('rule 1 refuses signers that do not rebuild the address, with no alias read', () => {
	const { address } = oneOfTwoAccount();
	const other = oneOfTwoAccount();

	expect(
		rebuildAccount(other.multisig, address),
	).toBeNull();
});

test('rule 2 refuses a pod whose own address is not in its alias set', () => {
	const { address, multisig } = oneOfTwoAccount();
	const other = oneOfTwoAccount();

	expect(rebuildAccount(multisig, address)).toBe(address);
	expect(
		checkActingSets([multisig], {
			kind: 'read',
			aliases: [other.address],
		}),
	).toMatchObject({ acting: [], refused: [multisig] });
});

test('an alias no shown set rebuilds is unidentified, and the pod still passes', () => {
	const { address, multisig } = oneOfTwoAccount();
	const other = oneOfTwoAccount();

	expect(
		checkActingSets([multisig], {
			kind: 'read',
			aliases: [address, other.address],
		}),
	).toMatchObject({
		acting: [{ set: multisig, address }],
		refused: [],
		unidentified: [other.address],
	});
});

test('an unread alias set leaves rule 2 unchecked', () => {
	const { multisig } = oneOfTwoAccount();

	expect(
		checkActingSets([multisig], { kind: 'failed' }),
	).toEqual({ kind: 'unchecked' });
});

test('of two shown sets, only the one that is an alias acts', () => {
	const { address } = oneOfTwoAccount();
	const current = oneOfTwoAccount();
	const stranger = oneOfTwoAccount();

	const shown = [current.multisig, stranger.multisig];
	const aliases: AliasRead = {
		kind: 'read',
		aliases: [address, current.address],
	};
	expect(checkActingSets(shown, aliases)).toEqual({
		kind: 'checked',
		acting: [
			{ set: current.multisig, address: current.address },
		],
		refused: [stranger.multisig],
		unidentified: [address],
	});
	expect(
		podActing(
			shown,
			aliases,
			current.keys[0].toSuiAddress(),
		),
	).toEqual({
		state: 'ok',
		signerSets: [current.multisig],
		unidentified: [address],
	});
	expect(
		podActing(
			shown,
			aliases,
			stranger.keys[0].toSuiAddress(),
		).state,
	).toBe('refused');
});

/** An entry of a pod's `signerSets`; the app never reads `acting`. */
function listed(
	multisig: ReturnType<typeof oneOfTwoAccount>['multisig'],
	acting = true,
) {
	return { ...multisig, acting };
}

test('the original set acts when the node lists the pod’s own address, though the API says it does not act', () => {
	const { address, keys, multisig } = oneOfTwoAccount();
	const current = oneOfTwoAccount();
	const stranger = oneOfTwoAccount();
	const pod = {
		address,
		signerSets: [
			listed(multisig, false),
			listed(current.multisig),
			listed(stranger.multisig),
		],
	};

	const acting = podActing(
		shownActingSets(pod),
		{ kind: 'read', aliases: [address, current.address] },
		keys[0].toSuiAddress(),
	);
	expect(acting.state).toBe('ok');
	expect(
		acting.signerSets.map((set) => set.address),
	).toEqual([current.address, address].sort());
	expect(acting.unidentified).toEqual([]);
});

const CHAIN = toBase58(new Uint8Array(32).fill(1));
const OTHER_CHAIN = toBase58(new Uint8Array(32).fill(2));

function signOnNetwork(
	shown: ReturnType<typeof oneOfTwoAccount>['multisig'][],
	signer: Ed25519Keypair,
	node: NodeFacts,
	namedChain: string | null = null,
) {
	return checkSignerOnNetwork({
		shown,
		signerAddress: signer.toSuiAddress(),
		namedChain,
		node,
	});
}

test('a member of a pod that never changed may sign on the network', () => {
	const { keys, address, multisig } = oneOfTwoAccount();

	expect(
		signOnNetwork([multisig], keys[0], {
			aliases: { kind: 'read', aliases: [address] },
			chain: CHAIN,
		}),
	).toBeNull();
});

test('a member may not sign once the pod’s address is not in its alias set', () => {
	const { keys, multisig } = oneOfTwoAccount();
	const other = oneOfTwoAccount();

	expect(
		signOnNetwork([multisig], keys[0], {
			aliases: { kind: 'read', aliases: [other.address] },
			chain: CHAIN,
		}),
	).toBe('notActing');
});

test('a key only in a shown set that is no alias may not sign, though another shown set is one', () => {
	const current = oneOfTwoAccount();
	const stranger = oneOfTwoAccount();

	expect(
		signOnNetwork(
			[current.multisig, stranger.multisig],
			stranger.keys[0],
			{
				aliases: {
					kind: 'read',
					aliases: [current.address],
				},
				chain: CHAIN,
			},
		),
	).toBe('notActing');
});

test('an unread alias set leaves signing unchecked', () => {
	const { keys, multisig } = oneOfTwoAccount();

	expect(
		signOnNetwork([multisig], keys[0], {
			aliases: { kind: 'failed' },
			chain: CHAIN,
		}),
	).toBe('unchecked');
});

test('bytes that name a chain must name the node’s', () => {
	const { keys, address, multisig } = oneOfTwoAccount();
	const aliases: AliasRead = {
		kind: 'read',
		aliases: [address],
	};

	expect(
		signOnNetwork(
			[multisig],
			keys[0],
			{ aliases, chain: CHAIN },
			CHAIN,
		),
	).toBeNull();
	expect(
		signOnNetwork(
			[multisig],
			keys[0],
			{ aliases, chain: CHAIN },
			OTHER_CHAIN,
		),
	).toBe('chain');
	expect(
		signOnNetwork(
			[multisig],
			keys[0],
			{ aliases, chain: null },
			CHAIN,
		),
	).toBe('unchecked');
	expect(
		signOnNetwork([multisig], keys[0], {
			aliases,
			chain: null,
		}),
	).toBeNull();
});

test('bytes naming another chain are refused even when the alias set is unread', () => {
	const { keys, multisig } = oneOfTwoAccount();

	expect(
		signOnNetwork(
			[multisig],
			keys[0],
			{ aliases: { kind: 'failed' }, chain: CHAIN },
			OTHER_CHAIN,
		),
	).toBe('chain');
});

test('under a pod, refuses a proposal named for another pod or whose original set doesn’t make up its address, though a listed set holds the key', async () => {
	const { keys, address, multisig } = oneOfTwoAccount();
	const other = oneOfTwoAccount();
	const transactionBytes = await transfer(
		undefined,
		address,
	);
	const digest = digestOf(transactionBytes);
	const sign = (
		signerSets: ShownPod['signerSets'] = [listed(multisig)],
		accountAddress = address,
	) =>
		checkProposalIntegrity(
			{
				transactionBytes,
				digest,
				accountAddress,
				signerSets: [listedSet(multisig)],
				notActingSets: [],
			},
			{
				pod: { address, signerSets },
				openedDigest: digest,
				signerAddress: keys[0].toSuiAddress(),
			},
		);

	expect(sign()).toBeNull();
	expect(
		sign([listed({ ...other.multisig, address })]),
	).toBe('signers');
	expect(sign(undefined, other.address)).toBe('sender');
	// No set at the pod's address, or only an unknown one there.
	expect(sign([listed(other.multisig)])).toBe('signers');
	expect(
		sign([
			{ kind: 'unknown', address },
			listed(other.multisig),
		]),
	).toBe('signers');
});

test('without a pod, rule 1 runs on the listed set that makes up the proposal’s address, and none refuses signing', async () => {
	const account = oneOfTwoAccount();
	const other = oneOfTwoAccount();
	const transactionBytes = await transfer(
		undefined,
		account.address,
	);
	const digest = digestOf(transactionBytes);
	const sign = (listed: typeof account) =>
		checkProposalIntegrity(
			{
				transactionBytes,
				digest,
				accountAddress: account.address,
				signerSets: [listedSet(listed.multisig)],
				notActingSets: [],
			},
			{
				pod: null,
				openedDigest: digest,
				signerAddress: listed.keys[0].toSuiAddress(),
			},
		);

	expect(sign(account)).toBeNull();
	expect(sign(other)).toBe('signers');
});

test('an original set listed as not acting only rebuilds the address: its key is no signer and it is neither shown nor counted', async () => {
	const original = oneOfTwoAccount();
	const current = oneOfTwoAccount();
	const transactionBytes = await transfer(
		undefined,
		original.address,
	);
	const digest = digestOf(transactionBytes);
	const received = (originalActs: boolean) =>
		actingOnly(
			v1Proposal({
				digest,
				transactionBytes,
				accountAddress: original.address,
				signedBy: [
					{
						address: original.keys[0].toSuiAddress(),
						publicKey: original.keys[0]
							.getPublicKey()
							.toSuiPublicKey(),
					},
				],
				signerSets: [
					listedSet({
						...current.multisig,
						original: false,
					}),
					listedSet({
						...original.multisig,
						acting: originalActs,
					}),
				],
			}),
		);
	const sign = (
		proposal: ReturnType<typeof received>,
		signer: Ed25519Keypair,
	) =>
		checkProposalIntegrity(proposal, {
			pod: null,
			openedDigest: digest,
			signerAddress: signer.toSuiAddress(),
		});
	const aliases: AliasRead = {
		kind: 'read',
		aliases: [current.address],
	};

	const proposal = received(false);
	expect(
		proposal.signerSets.map((set) => set.address),
	).toEqual([current.address]);
	expect(sign(proposal, current.keys[0])).toBeNull();
	expect(sign(proposal, original.keys[0])).toBe(
		'notSigner',
	);
	for (const read of [aliases, undefined])
		expect(
			toProposalCardInput(proposal, read, null)
				.checkedSignerSets,
		).toEqual(
			read
				? [expect.objectContaining({ currentWeight: 0 })]
				: [],
		);

	// Flagged acting, it is a shown set as before, which the node then refuses.
	const flagged = received(true);
	expect(sign(flagged, original.keys[0])).toBeNull();
	expect(
		signOnNetwork(flagged.signerSets, original.keys[0], {
			aliases,
			chain: CHAIN,
		}),
	).toBe('notActing');
});

test('counts every listed set that is an alias once the alias set is read, and only the set that makes up the address while it is unread or failed', () => {
	const { address, multisig } = oneOfTwoAccount();
	const current = oneOfTwoAccount();
	const sets = [current.multisig, multisig];

	expect(
		checkedSignerSets(sets, address, undefined),
	).toEqual([{ set: multisig, address }]);
	expect(
		checkedSignerSets(sets, address, { kind: 'failed' }),
	).toEqual([{ set: multisig, address }]);
	expect(
		checkedSignerSets(sets, address, {
			kind: 'read',
			aliases: [address, current.address],
		}).map((checked) => checked.set),
	).toEqual(sets);
});

test('a signer set the node’s alias set no longer holds was removed; a failed read says nothing', () => {
	const { address } = oneOfTwoAccount();
	const current = oneOfTwoAccount();

	expect(
		signerSetRemoved(address, {
			kind: 'read',
			aliases: [current.address],
		}),
	).toBe(true);
	expect(
		signerSetRemoved(address, {
			kind: 'read',
			aliases: [address, current.address],
		}),
	).toBe(false);
	expect(
		signerSetRemoved(address, { kind: 'failed' }),
	).toBe(false);
});
