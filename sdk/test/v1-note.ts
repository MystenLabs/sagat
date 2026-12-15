// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { publicKeyFromSuiBytes } from '@mysten/sui/verify';

import type { Composition } from '../src/index.js';

const sortedSet = (addresses: readonly string[]) =>
	[
		...new Set(
			addresses.map((a) => normalizeSuiAddress(a)),
		),
	].sort();

/** A version 1 composition note, as earlier changes wrote it: every set the writer knows in full, its keys inside. */
export function v1Note({
	account,
	before,
	after,
	known,
}: {
	account: string;
	before: readonly string[];
	after: readonly string[];
	known: readonly Composition[];
}): string[] {
	const sets = known.map((c) => ({
		address: MultiSigPublicKey.fromPublicKeys({
			threshold: c.threshold,
			publicKeys: c.members.map((m) => ({
				publicKey: publicKeyFromSuiBytes(m.publicKey),
				weight: m.weight,
			})),
		}).toSuiAddress(),
		threshold: c.threshold,
		members: c.members.map((m) => ({
			publicKey: m.publicKey,
			weight: m.weight,
		})),
	}));
	return [
		JSON.stringify({
			type: 'signer_change',
			version: 1,
			account: normalizeSuiAddress(account),
			before: sortedSet(before),
			after: sortedSet(after),
		}),
		...sortedSet([...before, ...after]).map((address) => {
			const set = sets.find((s) => s.address === address);
			return JSON.stringify(
				set
					? { type: 'signer_set', version: 1, ...set }
					: {
							type: 'other_signer_set',
							version: 1,
							address,
						},
			);
		}),
	];
}
