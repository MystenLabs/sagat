// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Pods Connect. An app session names an app's origin and the account it
 * uses as its wallet. A signer of the account opens it, and it gives the
 * app two things only: a proposal a signer makes for it carries its origin,
 * and it can read where the proposals with its origin stand. It signs
 * nothing and proposes nothing by itself.
 */

import {
	AppSessionAccountSchema,
	type AppSessionAccount,
} from '@mysten/sagat/v1';
import { TransactionError } from '@mysten/sui/client';
import { type PublicKey } from '@mysten/sui/cryptography';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { toBase64 } from '@mysten/sui/utils';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

import { JWT_SECRET } from '../db/env';
import {
	ProposalStatus,
	type SignerSetWithMembers,
} from '../db/schema';
import { ValidationError } from '../errors';
import {
	getSuiClient,
	type SuiNetwork,
} from '../utils/client';
import { parsePublicKey } from '../utils/pubKey';
import { refreshAccount } from './accounts.service';
import { notAcceptedSignerError } from './membership.service';
import { settleProposal } from './proposals.service';
import {
	actingSetsOn,
	resolveAccountSigners,
	signsFor,
} from './signers.service';

// Apart from the `cookie` and `script` subjects, so neither kind of token passes for the other.
const SUBJECT = 'app';
const ISSUER = 'sui-pods';
const LIFETIME_SECONDS = 30 * 24 * 60 * 60;

// All a pod does for an app: what the app asks to execute becomes a proposal.
const FEATURES = ['sui:signAndExecuteTransaction'];

const chainOf = (network: SuiNetwork) => `sui:${network}`;

const secret = () => new TextEncoder().encode(JWT_SECRET);

export type AppSession = {
	origin: string;
	accounts: AppSessionAccount[];
	expiresAt: Date;
};

// The key the account's address is derived from, or '' when the set does not make it up.
const accountPublicKey = (
	address: string,
	set: SignerSetWithMembers | null,
) => {
	if (!set) return '';
	try {
		const key = MultiSigPublicKey.fromPublicKeys({
			threshold: set.threshold,
			publicKeys: set.members.map((member) => ({
				publicKey: parsePublicKey(member.publicKey),
				weight: member.weight,
			})),
		});
		return key.toSuiAddress() === address
			? key.toSuiPublicKey()
			: '';
	} catch {
		return '';
	}
};

/**
 * Opens an app session for `origin` on the account, for a caller whose
 * accepted key signs for it on `network`. It names the account on every
 * network of `networks`: whoever proposes for the app is checked on the
 * proposal's own network when they do.
 */
export const createAppSession = async ({
	address,
	origin,
	network,
	networks,
	callerKeys,
}: {
	address: string;
	origin: string;
	network: SuiNetwork;
	networks: SuiNetwork[];
	callerKeys: PublicKey[];
}) => {
	await refreshAccount(address, network);
	const keys = callerKeys.map((key) =>
		key.toSuiPublicKey(),
	);
	const signers = await resolveAccountSigners(
		address,
		actingSetsOn(network),
	);
	if (!signers || !signsFor(signers, keys, true))
		throw notAcceptedSignerError(signers, keys);

	const account: AppSessionAccount = {
		address,
		publicKey: accountPublicKey(
			address,
			signers.originalSet,
		),
		...(signers.accountName
			? { label: signers.accountName }
			: {}),
		chains: networks.map(chainOf),
		features: FEATURES,
	};

	const issuedAt = Math.floor(Date.now() / 1000);
	const expiresAt = issuedAt + LIFETIME_SECONDS;
	// The claims `@mysten/window-wallet-core` reads a session from.
	const session = await new SignJWT({
		payload: { accounts: [account] },
	})
		.setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
		.setSubject(SUBJECT)
		.setIssuer(ISSUER)
		.setAudience(origin)
		.setIssuedAt(issuedAt)
		.setExpirationTime(expiresAt)
		.sign(secret());

	return {
		session,
		origin,
		accounts: [account],
		expiresAt: new Date(expiresAt * 1000),
	};
};

const ClaimsSchema = z.object({
	aud: z.string(),
	exp: z.number(),
	payload: z.object({
		accounts: z.array(AppSessionAccountSchema),
	}),
});

// What a session this API issued says, or null for anything else.
export const readAppSession = async (
	session: string,
): Promise<AppSession | null> => {
	try {
		const { payload } = await jwtVerify(session, secret(), {
			algorithms: ['HS256'],
			subject: SUBJECT,
			issuer: ISSUER,
		});
		const claims = ClaimsSchema.parse(payload);
		return {
			origin: claims.aud,
			accounts: claims.payload.accounts,
			expiresAt: new Date(claims.exp * 1000),
		};
	} catch {
		return null;
	}
};

export const coversAccount = (
	session: AppSession,
	accountAddress: string,
	network?: SuiNetwork,
) =>
	session.accounts.some(
		(account) =>
			account.address === accountAddress &&
			(!network ||
				account.chains.includes(chainOf(network))),
	);

// The origin a proposal made with the session carries.
export const originOfAppSession = async (
	session: string,
	accountAddress: string,
	network: SuiNetwork,
) => {
	const read = await readAppSession(session);
	if (!read)
		throw new ValidationError(
			'The app session is not valid or has expired.',
		);
	if (!coversAccount(read, accountAddress, network))
		throw new ValidationError(
			'The app session does not cover this account on this network.',
		);
	return read.origin;
};

// The signature and effects of an executed transaction, or null while the node does not have it.
const readExecution = async (
	network: SuiNetwork,
	digest: string,
) => {
	const result = await getSuiClient(network)
		.getTransaction({ digest, include: { effects: true } })
		.catch((error) => {
			if (
				error instanceof TransactionError &&
				error.reason === 'notFound'
			)
				return null;
			throw error;
		});
	if (!result) return null;
	const transaction =
		result.$kind === 'Transaction'
			? result.Transaction
			: result.FailedTransaction;
	const [signature] = transaction.signatures;
	const effects = transaction.effects.bcs;
	return signature && effects
		? { signature, effects: toBase64(effects) }
		: null;
};

/**
 * Where a proposal the session's app asked for stands. Any other proposal,
 * the account's own included, is not found.
 */
export const getConnectProposal = async (
	digest: string,
	session: AppSession,
) => {
	const proposal = await settleProposal(
		digest,
		(found) =>
			found.origin === session.origin &&
			coversAccount(session, found.accountAddress),
	);
	const executed =
		proposal.status === ProposalStatus.SUCCESS ||
		proposal.status === ProposalStatus.FAILURE;
	return {
		digest: proposal.digest,
		status: ProposalStatus[proposal.status] as
			'PENDING' | 'CANCELLED' | 'SUCCESS' | 'FAILURE',
		transactionBytes: proposal.transactionBytes,
		execution: executed
			? await readExecution(
					proposal.network as SuiNetwork,
					proposal.digest,
				)
			: null,
	};
};
