// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	parseSerializedSignature,
	SIGNATURE_SCHEME_TO_FLAG,
	SIGNATURE_SCHEME_TO_SIZE,
	type PublicKey,
} from '@mysten/sui/cryptography';
import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519';
import { MLDSA65PublicKey } from '@mysten/sui/keypairs/mldsa65';
import { Secp256k1PublicKey } from '@mysten/sui/keypairs/secp256k1';
import { Secp256r1PublicKey } from '@mysten/sui/keypairs/secp256r1';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { fromBase64 } from '@mysten/sui/utils';
import { publicKeyFromRawBytes } from '@mysten/sui/verify';

import { CommonError, ValidationError } from '../errors';

export const parsePublicKey = (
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
			throw new ValidationError(
				'Public keys must have a sui flag. You can export them using `toSuiPublicKey()` instead of `toBase64()`.',
			);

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

	throw new ValidationError(
		'Only Ed25519, Secp256k1, Secp256r1, and ML-DSA-65 are supported. Also, public keys must have a sui flag. You can export them using `toSuiPublicKey()` instead of `toBase64()`.',
	);
};

// Reads the signer's key, or null for a scheme without one we support.
// Throws `InvalidSignature` if the signature cannot be read.
const readSignerKey = (
	signature: string,
): PublicKey | null => {
	try {
		const signatureData =
			parseSerializedSignature(signature);

		if (signatureData.signatureScheme === 'ED25519')
			return new Ed25519PublicKey(signatureData.publicKey);
		if (signatureData.signatureScheme === 'Secp256k1')
			return new Secp256k1PublicKey(
				signatureData.publicKey,
			);
		if (signatureData.signatureScheme === 'Secp256r1')
			return new Secp256r1PublicKey(
				signatureData.publicKey,
			);
		if (signatureData.signatureScheme === 'MLDSA65')
			return new MLDSA65PublicKey(signatureData.publicKey);

		return null;
	} catch {
		throw new CommonError('InvalidSignature');
	}
};

// Gets a public key from a serialized signature.
export const getPublicKeyFromSerializedSignature = (
	signature: string,
): PublicKey => {
	const publicKey = readSignerKey(signature);
	if (publicKey) return publicKey;

	throw new ValidationError(
		'Invalid signature scheme. Only Ed25519, Secp256k1, Secp256r1, and ML-DSA-65 are supported. zkLogin wallets are not supported.',
	);
};

export const signerAddressOf = (
	signature: string,
): string | null => {
	try {
		const parsed = parseSerializedSignature(signature);
		return (
			parsed.signatureScheme === 'MultiSig'
				? new MultiSigPublicKey(parsed.multisig.multisigPk)
				: publicKeyFromRawBytes(
						parsed.signatureScheme,
						parsed.publicKey,
					)
		).toSuiAddress();
	} catch {
		return null;
	}
};
