// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { expect, test } from 'bun:test';

import { InvitationListResponse } from '../src/v1/public-keys.js';

const newKey = () => {
	const key = new Ed25519Keypair().getPublicKey();
	return {
		address: key.toSuiAddress(),
		publicKey: key.toSuiPublicKey(),
	};
};

// One invitation to a pod whose one set holds `members`.
const invitation = (
	members: { address: string }[],
	publicKeys: Record<string, string>,
) =>
	InvitationListResponse.safeParse({
		network: 'localnet',
		invitations: [
			{
				address: members[0].address,
				name: null,
				createdBy: members[0].address,
				createdAt: '2026-12-01T10:00:00.000Z',
				signerSets: [
					{
						kind: 'signer_set',
						address: members[0].address,
						threshold: 2,
						members: members.map(({ address }, order) => ({
							address,
							weight: 1,
							order,
							answer: 'invited',
							label: null,
						})),
						acting: true,
						original: true,
					},
				],
				signerSetsStale: false,
			},
		],
		publicKeys,
	});

test('publicKeys that file a key under another address or leave a member out are refused', () => {
	const [a, b] = [0, 1].map(newKey);
	const read = (publicKeys: Record<string, string>) =>
		invitation([a, b], publicKeys);

	expect(
		read({
			[a.address]: a.publicKey,
			[b.address]: b.publicKey,
		}).data?.invitations[0].signerSets[0],
	).toMatchObject({ members: [a, b] });
	expect(
		read({
			[a.address]: b.publicKey,
			[b.address]: a.publicKey,
		}).error?.issues,
	).toMatchObject([{ code: 'custom' }]);
	expect(
		read({ [a.address]: a.publicKey }).error?.issues,
	).toMatchObject([{ code: 'custom' }]);
});

test('publicKeys that file a multisig key under its own address are refused', () => {
	const a = newKey();
	const multisig = MultiSigPublicKey.fromPublicKeys({
		threshold: 1,
		publicKeys: [
			{
				publicKey: new Ed25519Keypair().getPublicKey(),
				weight: 1,
			},
		],
	});
	const set = {
		address: multisig.toSuiAddress(),
		publicKey: multisig.toSuiPublicKey(),
	};

	expect(
		invitation([a, set], {
			[a.address]: a.publicKey,
			[set.address]: set.publicKey,
		}).error?.issues,
	).toMatchObject([{ code: 'custom' }]);
});
