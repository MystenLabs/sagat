// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Apps that use Pods as a web wallet. A key shares some of its pods with an
 * app's origin; the app gets a session token naming that connection, and
 * proposals it asks for carry its origin. The token is checked here on every
 * proposal, so the origin a proposal shows is the one the token was made for.
 */

import { type DappProposalExecution } from '@mysten/sagat';
import { type PublicKey } from '@mysten/sui/cryptography';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import {
	isValidSuiAddress,
	normalizeSuiAddress,
	toBase64,
} from '@mysten/sui/utils';
import {
	and,
	desc,
	eq,
	inArray,
	isNull,
} from 'drizzle-orm';
import { jwtVerify, SignJWT } from 'jose';

import { db } from '../db';
import { JWT_SECRET, SUPPORTED_NETWORKS } from '../db/env';
import {
	ProposalStatus,
	SchemaDappConnections,
	type DappConnection,
} from '../db/schema';
import {
	ApiAuthError,
	CommonError,
	NotFoundError,
	ValidationError,
} from '../errors';
import {
	getSuiClient,
	type SuiNetwork,
} from '../utils/client';
import { parsePublicKey } from '../utils/pubKey';
import { isAccountSigner } from './membership.service';
import { getSignerSet } from './multisig.service';
import { getProposalWithOnChainStatus } from './proposals.service';

const SESSION_ISSUER = 'pods';
// Apps keep the session as long as Slush's: revoking it is the way out.
const SESSION_LIFETIME = '365d';
const MAX_APP_NAME_LENGTH = 255;
// At most this many pods in one connection, to bound the token's size.
const MAX_SHARED_PODS = 20;
const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The only wallet-standard feature a pod's account offers an app. */
const DAPP_ACCOUNT_FEATURES = [
	'sui:signAndExecuteTransaction',
];

// Its own key, so that a session token can never pass as a sign-in token.
const getSessionSecret = () =>
	new TextEncoder().encode(`dapp-session:${JWT_SECRET}`);

/** The networks a pod is offered on. Pods does not support devnet. */
const dappChains = () =>
	SUPPORTED_NETWORKS.filter(
		(network) => network !== 'devnet',
	).map((network) => `sui:${network}`);

/** One account in a session token, in `@mysten/window-wallet-core`'s shape. */
type DappSessionAccount = {
	address: string;
	// The original signer set's `MultiSigPublicKey`, base64 with its scheme
	// flag first, as wallet-standard accounts carry a key.
	publicKey: string;
	label?: string;
	chains: string[];
	features: string[];
};

type DappSessionClaims = {
	payload: { accounts: DappSessionAccount[] };
};

// Hosts an app may be served from over plain http: a developer's machine.
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The scheme, host and port of an app URL. Only https apps can connect, or
 * http ones on this machine, since a session sent over http can be read on
 * the way.
 */
const normalizeOrigin = (value: unknown): string => {
	if (typeof value !== 'string')
		throw new ValidationError('The app origin is missing.');
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ValidationError(
			'The app origin is not a valid URL.',
		);
	}
	if (
		url.protocol !== 'https:' &&
		!(
			url.protocol === 'http:' &&
			LOOPBACK_HOSTS.includes(url.hostname)
		)
	)
		throw new ValidationError(
			'The app origin must be an https URL, or http on localhost.',
		);
	return url.origin;
};

const normalizeAppName = (value: unknown): string => {
	if (typeof value !== 'string' || !value.trim())
		return 'Unnamed app';
	return value.trim().slice(0, MAX_APP_NAME_LENGTH);
};

/** The account as an app sees it: the pod's address, name and multisig key. */
const sessionAccount = async (
	address: string,
): Promise<DappSessionAccount> => {
	const set = await getSignerSet(address);
	const publicKey = MultiSigPublicKey.fromPublicKeys({
		threshold: set.threshold,
		publicKeys: [...set.members]
			.sort((a, b) => a.order - b.order)
			.map((member) => ({
				publicKey: parsePublicKey(member.publicKey),
				weight: member.weight,
			})),
	});
	// The original set always rebuilds the account's address.
	if (publicKey.toSuiAddress() !== address)
		throw new ValidationError(
			'The pod’s signers do not rebuild its address.',
		);
	return {
		address,
		publicKey: toBase64(publicKey.toSuiBytes()),
		...(set.name ? { label: set.name } : {}),
		chains: dappChains(),
		features: DAPP_ACCOUNT_FEATURES,
	};
};

const issueSession = (
	connection: DappConnection,
	accounts: DappSessionAccount[],
) =>
	new SignJWT({ payload: { accounts } })
		.setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
		.setIssuer(SESSION_ISSUER)
		.setAudience(connection.origin)
		.setSubject(connection.publicKey)
		.setJti(connection.id)
		.setIssuedAt()
		.setExpirationTime(SESSION_LIFETIME)
		.sign(getSessionSecret());

/**
 * Shares pods with an app. The connecting key must be one of the caller's
 * and an accepted signer of every pod. Returns the app's session token, and
 * revokes the ones the key gave the app before: connecting again replaces
 * what the app was given.
 */
export const createDappConnection = async ({
	callerKeys,
	publicKey: rawPublicKey,
	origin: rawOrigin,
	appName: rawAppName,
	accountAddresses: rawAddresses,
}: {
	callerKeys: PublicKey[];
	publicKey: unknown;
	origin: unknown;
	appName: unknown;
	accountAddresses: unknown;
}) => {
	const origin = normalizeOrigin(rawOrigin);
	const appName = normalizeAppName(rawAppName);

	if (typeof rawPublicKey !== 'string')
		throw new ValidationError('The public key is missing.');
	const key = callerKeys.find(
		(candidate) =>
			candidate.toSuiPublicKey() === rawPublicKey,
	);
	if (!key) throw new ApiAuthError('AccessDenied');

	if (
		!Array.isArray(rawAddresses) ||
		rawAddresses.length === 0 ||
		rawAddresses.length > MAX_SHARED_PODS
	)
		throw new ValidationError(
			`Share between 1 and ${MAX_SHARED_PODS} pods.`,
		);
	const addresses = [
		...new Set(
			rawAddresses.map((address) => {
				if (
					typeof address !== 'string' ||
					!isValidSuiAddress(address)
				)
					throw new CommonError('InvalidAddress');
				return normalizeSuiAddress(address);
			}),
		),
	];

	for (const address of addresses)
		if (
			!(await isAccountSigner(address, [key], {
				acceptedOnly: true,
				scope: { kind: 'original' },
			}))
		)
			throw new ApiAuthError('NotAMultisigMember');

	const accounts = await Promise.all(
		addresses.map(sessionAccount),
	);

	const connection = await db.transaction(async (tx) => {
		await tx
			.update(SchemaDappConnections)
			.set({ revokedAt: new Date() })
			.where(
				and(
					eq(SchemaDappConnections.origin, origin),
					eq(
						SchemaDappConnections.publicKey,
						key.toSuiPublicKey(),
					),
					isNull(SchemaDappConnections.revokedAt),
				),
			);
		const [created] = await tx
			.insert(SchemaDappConnections)
			.values({
				origin,
				appName,
				publicKey: key.toSuiPublicKey(),
				accountAddresses: addresses,
			})
			.returning();
		return created;
	});

	return {
		connection,
		session: await issueSession(connection, accounts),
	};
};

/** The connections the caller's keys made, newest first, revoked ones left out. */
export const listDappConnections = async (
	callerKeys: PublicKey[],
) =>
	db
		.select()
		.from(SchemaDappConnections)
		.where(
			and(
				inArray(
					SchemaDappConnections.publicKey,
					callerKeys.map((key) => key.toSuiPublicKey()),
				),
				isNull(SchemaDappConnections.revokedAt),
			),
		)
		.orderBy(desc(SchemaDappConnections.createdAt));

/** Ends a connection: its token stops working for new proposals. */
export const revokeDappConnection = async ({
	id,
	callerKeys,
}: {
	id: string;
	callerKeys: PublicKey[];
}) => {
	if (!UUID.test(id)) throw new NotFoundError();
	const [revoked] = await db
		.update(SchemaDappConnections)
		.set({ revokedAt: new Date() })
		.where(
			and(
				eq(SchemaDappConnections.id, id),
				inArray(
					SchemaDappConnections.publicKey,
					callerKeys.map((key) => key.toSuiPublicKey()),
				),
				isNull(SchemaDappConnections.revokedAt),
			),
		)
		.returning();
	if (!revoked) throw new NotFoundError();
};

const invalidSession = () =>
	new ValidationError(
		'This app’s Pods session is no longer valid. Disconnect and connect the app to Pods again.',
	);

/**
 * Checks an app's session for a request about one pod on one network: the
 * token is ours and for this origin, its connection is live, and it shares
 * the pod on that chain.
 */
export const verifyDappSession = async ({
	session,
	origin: rawOrigin,
	address,
	network,
}: {
	session: unknown;
	origin: unknown;
	address: unknown;
	network: SuiNetwork;
}) => {
	const origin = normalizeOrigin(rawOrigin);
	if (
		typeof address !== 'string' ||
		!isValidSuiAddress(address)
	)
		throw new CommonError('InvalidAddress');
	if (typeof session !== 'string') throw invalidSession();

	let claims: DappSessionClaims & { jti?: string };
	try {
		const verified = await jwtVerify(
			session,
			getSessionSecret(),
			{
				issuer: SESSION_ISSUER,
				audience: origin,
				algorithms: ['HS256'],
			},
		);
		claims = verified.payload as typeof claims;
	} catch {
		throw invalidSession();
	}

	if (!claims.jti || !UUID.test(claims.jti))
		throw invalidSession();
	const connection =
		await db.query.SchemaDappConnections.findFirst({
			where: eq(SchemaDappConnections.id, claims.jti),
		});
	if (
		!connection ||
		connection.revokedAt ||
		connection.origin !== origin
	)
		throw invalidSession();

	const account = claims.payload?.accounts?.find(
		(candidate) =>
			candidate.address === normalizeSuiAddress(address),
	);
	if (
		!account ||
		!connection.accountAddresses.includes(account.address)
	)
		throw new ValidationError(
			'This pod was not shared with the app.',
		);
	if (!account.chains.includes(`sui:${network}`))
		throw new ValidationError(
			`This pod is not offered to the app on ${network}.`,
		);

	return { connection, account };
};

/** Records that a session was used, for the list of connected apps. */
export const touchDappConnection = async (id: string) => {
	await db
		.update(SchemaDappConnections)
		.set({ lastUsedAt: new Date() })
		.where(eq(SchemaDappConnections.id, id));
};

/**
 * Whether a proposal's transaction ran, for the app that asked for it. Once
 * it has, the bytes, the combined signature and the BCS effects, which is
 * what a wallet answers `signAndExecuteTransaction` with. Public: it only
 * reads the chain.
 */
export const getProposalExecution = async (
	digest: string,
): Promise<DappProposalExecution> => {
	const { proposal, status } =
		await getProposalWithOnChainStatus(digest);

	if (status === ProposalStatus.CANCELLED)
		return { status: 'cancelled', digest };
	if (status === ProposalStatus.PENDING)
		return { status: 'pending', digest };

	const result = await getSuiClient(
		proposal.network as SuiNetwork,
	).getTransaction({
		digest,
		include: { effects: true },
	});
	const tx = result.Transaction ?? result.FailedTransaction;
	if (!tx?.effects?.bcs || !tx.signatures[0])
		return { status: 'pending', digest };

	return {
		status:
			status === ProposalStatus.SUCCESS
				? 'success'
				: 'failure',
		digest,
		// The stored bytes are the built `TransactionData`, as executed.
		bytes: proposal.transactionBytes,
		signature: tx.signatures[0],
		effects: toBase64(tx.effects.bcs),
	};
};
