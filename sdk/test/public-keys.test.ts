// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { expect, test } from 'bun:test';

import { InvitationListResponse } from '../src/v1/public-keys.js';

test('publicKeys that file a key under another address or leave a member out are refused', () => {
	const [a, b] = [0, 1].map(() => {
		const key = new Ed25519Keypair().getPublicKey();
		return {
			address: key.toSuiAddress(),
			publicKey: key.toSuiPublicKey(),
		};
	});
	const read = (publicKeys: Record<string, string>) =>
		InvitationListResponse.safeParse({
			network: 'localnet',
			invitations: [
				{
					address: a.address,
					name: null,
					createdBy: a.address,
					createdAt: '2026-12-01T10:00:00.000Z',
					signerSets: [
						{
							kind: 'signer_set',
							address: a.address,
							threshold: 2,
							members: [a, b].map(({ address }, order) => ({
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
