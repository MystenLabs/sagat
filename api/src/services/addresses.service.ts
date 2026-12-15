// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Registered public keys and the Sui addresses they derive (keys are
 * registered when they connect, are passed to `POST /addresses`, or are put
 * in a multisig), plus loading signer sets by address.
 */

import { type PublicKey } from '@mysten/sui/cryptography';
import { eq, inArray } from 'drizzle-orm';

import { LIMITS } from '../constants/limits';
import { db } from '../db';
import {
	SchemaAddresses,
	type Address,
	type SignerSetWithMembers,
} from '../db/schema';
import { ValidationError } from '../errors';
import { SignerSetDataLoader } from '../loaders/signer-set.loader';
import { parsePublicKey } from '../utils/pubKey';

/**
 * Registers multiple public keys in the addresses table
 */
export async function registerPublicKeys(
	publicKeys: PublicKey[],
	executor: Pick<typeof db, 'insert'> = db,
): Promise<void> {
	if (publicKeys.length === 0) return;

	// Sorted so concurrent registrations can't deadlock.
	const addressData = publicKeys
		.map((pubKey) => ({
			publicKey: pubKey.toSuiPublicKey(),
			address: pubKey.toSuiAddress(),
		}))
		.toSorted((a, b) =>
			a.publicKey < b.publicKey
				? -1
				: a.publicKey > b.publicKey
					? 1
					: 0,
		);

	await executor
		.insert(SchemaAddresses)
		.values(addressData)
		.onConflictDoNothing();
}

/**
 * Registers public keys from base64 strings
 */
export async function registerPublicKeyStrings(
	publicKeyStrings: string[],
): Promise<void> {
	if (publicKeyStrings.length === 0) return;

	const publicKeys = publicKeyStrings.map((keyStr) =>
		parsePublicKey(keyStr),
	);
	await registerPublicKeys(publicKeys);
}

/**
 * Registers the caller's keys and any extra keys they pass. Extra keys that
 * fail to parse are skipped.
 */
export async function registerCallerKeys({
	callerKeys,
	extraPublicKeys = [],
}: {
	callerKeys: PublicKey[];
	extraPublicKeys?: unknown;
}): Promise<void> {
	if (
		!Array.isArray(extraPublicKeys) ||
		extraPublicKeys.length > LIMITS.maxExtraPublicKeys
	)
		throw new ValidationError(
			`extraPublicKeys must be a list of at most ${LIMITS.maxExtraPublicKeys} public keys.`,
		);

	let skipped = 0;
	const parsedExtraKeys = extraPublicKeys
		.map((keyStr) => {
			try {
				return parsePublicKey(keyStr);
			} catch {
				skipped++;
				return null;
			}
		})
		.filter((key) => key !== null);

	if (skipped > 0)
		// eslint-disable-next-line no-console
		console.warn(
			`Skipped ${skipped} extra public keys that failed to parse`,
		);

	await registerPublicKeys([
		...callerKeys,
		...parsedExtraKeys,
	]);
}

// The registered public key of an address.
export async function getRegisteredAddress(
	address: string,
): Promise<Address> {
	const addr = await db.query.SchemaAddresses.findFirst({
		where: eq(SchemaAddresses.address, address),
	});

	if (!addr)
		throw new ValidationError(
			'Address is not registered in the system.',
		);

	return addr;
}

// The registered keys of `addresses`, in order; unregistered ones are left out.
export async function getRegisteredPublicKeys(
	addresses: string[],
): Promise<PublicKey[]> {
	if (addresses.length === 0) return [];

	const rows = await db
		.select()
		.from(SchemaAddresses)
		.where(inArray(SchemaAddresses.address, addresses));

	const keys = new Map<string, PublicKey>();
	for (const row of rows) {
		try {
			const key = parsePublicKey(row.publicKey);
			if (key.toSuiAddress() === row.address)
				keys.set(row.address, key);
		} catch {
			// A key we cannot read does not sign in.
		}
	}

	return addresses.flatMap((address) => {
		const key = keys.get(address);
		return key ? [key] : [];
	});
}

/**
 * Expands signer set addresses to full SignerSetWithMembers objects, with all
 * members. Unknown addresses are left out.
 */
export async function expandSignerSetsWithMembers(
	signerSetAddresses: string[],
): Promise<SignerSetWithMembers[]> {
	if (signerSetAddresses.length === 0) return [];

	const signerSets = await SignerSetDataLoader.loadMany(
		signerSetAddresses,
	);

	return signerSets.filter(
		Boolean,
	) as SignerSetWithMembers[];
}
