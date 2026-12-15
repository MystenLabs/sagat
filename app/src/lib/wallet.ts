// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	SIGNATURE_FLAG_TO_SCHEME,
	SIGNATURE_SCHEME_TO_FLAG,
	SIGNATURE_SCHEME_TO_SIZE,
	type PublicKey,
	type SignatureFlag,
	type SignatureScheme,
} from '@mysten/sui/cryptography';
import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519';
import { MLDSA65PublicKey } from '@mysten/sui/keypairs/mldsa65';
import { Secp256k1PublicKey } from '@mysten/sui/keypairs/secp256k1';
import { Secp256r1PublicKey } from '@mysten/sui/keypairs/secp256r1';
import { fromBase64 } from '@mysten/sui/utils';
import {
	publicKeyFromRawBytes,
	publicKeyFromSuiBytes,
} from '@mysten/sui/verify';

import { content } from '../content';

const ERRORS = content.errors;

// Format the expiry time for the signature message
export function getExpiryTime(): string {
	const expiry = new Date();
	expiry.setMinutes(expiry.getMinutes() + 30); // 30 minutes from now
	return expiry.toISOString();
}

// Create the auth message that needs to be signed
export function createAuthMessage(expiry: string): string {
	return `Verifying address ownership until: ${expiry}`;
}

export const extractPublicKeyFromBase64 = (
	publicKey: string,
): PublicKey => {
	const bytes = fromBase64(publicKey);

	// if bytes length === 33, we only accept ed25519 ones.
	if (
		bytes.length ===
		SIGNATURE_SCHEME_TO_SIZE.ED25519 + 1
	) {
		const flag = bytes[0];
		const data = bytes.slice(1);

		if (flag !== SIGNATURE_SCHEME_TO_FLAG.ED25519)
			throw new Error(ERRORS.publicKeyWithoutFlag);

		return new Ed25519PublicKey(data);
	}

	// For length === 34, we know it's either secp256k1, or secp256r1
	if (
		bytes.length ===
		SIGNATURE_SCHEME_TO_SIZE.Secp256k1 + 1
	) {
		const flag = bytes[0];
		const data = bytes.slice(1);

		if (flag === SIGNATURE_SCHEME_TO_FLAG.Secp256k1)
			return new Secp256k1PublicKey(data);
		if (flag === SIGNATURE_SCHEME_TO_FLAG.Secp256r1)
			return new Secp256r1PublicKey(data);
	}

	if (
		bytes.length === SIGNATURE_SCHEME_TO_SIZE.MLDSA65 + 1 &&
		bytes[0] === SIGNATURE_SCHEME_TO_FLAG.MLDSA65
	)
		return new MLDSA65PublicKey(bytes.slice(1));

	throw new Error(ERRORS.unsupportedPublicKey);
};

/**
 * Whether a Sui public key or serialized signature is ML-DSA's, which runs
 * to thousands of characters: both start with the scheme's flag.
 */
export function isMlDsa(value: string): boolean {
	try {
		// Four characters decode to the first three bytes.
		return (
			fromBase64(value.slice(0, 4))[0] ===
			SIGNATURE_SCHEME_TO_FLAG.MLDSA65
		);
	} catch {
		return false;
	}
}

/**
 * The scheme of a wallet account's key when it's certainly one we can't
 * take: `accountPublicKey` reads it, so it matches its address, and it
 * isn't a supported type. Anything else, an unreadable key included, signs
 * in as usual and the API has the last word.
 */
export function unsupportedAccountScheme(account: {
	address: string;
	publicKey: ArrayLike<number>;
}): SignatureScheme | undefined {
	const key = accountPublicKey(account);
	if (!key) return undefined;
	try {
		extractPublicKeyFromBase64(key.publicKey);
		return undefined;
	} catch {
		return key.scheme;
	}
}

/** The scheme of a Sui public key, if it parses. */
export function publicKeyScheme(
	publicKey: string,
): SignatureScheme | undefined {
	try {
		const parsed = publicKeyFromSuiBytes(publicKey);
		// Some non-Sui bytes misparse; keep only exact round-trips.
		if (parsed.toSuiPublicKey() !== publicKey)
			return undefined;
		return SIGNATURE_FLAG_TO_SCHEME[
			parsed.flag() as SignatureFlag
		];
	} catch {
		return undefined;
	}
}

// The key types a wallet may share without the flag byte.
const RAW_SCHEMES: SignatureScheme[] = [
	'ED25519',
	'Secp256k1',
	'Secp256r1',
	'MLDSA65',
	'Passkey',
	'ZkLogin',
];

/**
 * A wallet account's key in Sui format, and its scheme: the reading of the
 * shared bytes, with or without the flag byte, that derives the account's
 * address.
 */
export function accountPublicKey({
	address,
	publicKey,
}: {
	address: string;
	publicKey: ArrayLike<number>;
}):
	| { publicKey: string; scheme: SignatureScheme }
	| undefined {
	const bytes = new Uint8Array(publicKey);
	const readings = [
		() => publicKeyFromSuiBytes(bytes, { address }),
		...RAW_SCHEMES.map(
			(scheme) => () =>
				publicKeyFromRawBytes(scheme, bytes, { address }),
		),
	];
	for (const read of readings) {
		try {
			const key = read();
			return {
				publicKey: key.toSuiPublicKey(),
				scheme:
					SIGNATURE_FLAG_TO_SCHEME[
						key.flag() as SignatureFlag
					],
			};
		} catch {
			// Not this reading.
		}
	}
	return undefined;
}
