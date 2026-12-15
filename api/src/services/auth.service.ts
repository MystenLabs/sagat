// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { PersonalMessages } from '@mysten/sagat';
import { type PublicKey } from '@mysten/sui/cryptography';
import { type Context, type Handler } from 'hono';
import {
	deleteCookie,
	getCookie,
	setCookie,
} from 'hono/cookie';
import { jwtVerify, SignJWT } from 'jose';

import { JWT_SECRET } from '../db/api-env';
import { CommonError, ValidationError } from '../errors';
import { activeJwtTokens, authAttempts } from '../metrics';
import { validateExpiry } from '../utils/expiry';
import { parsePublicKey } from '../utils/pubKey';
import {
	getRegisteredPublicKeys,
	registerPublicKeys,
} from './addresses.service';
import { verifySignedMessage } from './signatures.service';

export const JWT_COOKIE_NAME = 'connected-wallet';

const COOKIE_OPTIONS = {
	sameSite: 'Lax',
	secure: true,
	httpOnly: true,
	path: '/',
} as const;

// Only allow up to 10 keys per session, to control querying depth.
const MAX_SESSION_KEYS = 10;

const getJwtSecret = () =>
	new TextEncoder().encode(JWT_SECRET);

// Issue a JWT for the user. Cookies name addresses, so large keys still fit.
const issueJwt = async (
	payload:
		{ addresses: string[] } | { publicKeys: string[] },
	subject: 'cookie' | 'script',
) => {
	return (
		new SignJWT(payload)
			.setSubject(subject)
			.setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
			// It's super long. The data is not extremely confidential so it's fairly safe to prioritize UX.
			// We can always revisit our JWT approach the more we productionize (E.g. introduce a layer of "account" that owns multiple keys)
			.setExpirationTime(
				subject === 'cookie' ? '365d' : '1h',
			)
			.sign(getJwtSecret())
	);
};

export type AuthEnv = {
	Variables: {
		publicKeys: PublicKey[];
	};
};

// Connect to the system for a script, this only grants access to a single
// public key data.
// Script tokens are short-lived (1hr), matching the maximum duration of a signature.
export const connectForScript: Handler = async (c) => {
	try {
		const { signature, expiry } = await c.req.json();
		validateExpiry(expiry);

		const pubKey = await verifySignedMessage(
			signature,
			PersonalMessages.connect(expiry),
		);

		const jwt = await issueJwt(
			{ publicKeys: [pubKey.toSuiPublicKey()] },
			'script',
		);

		authAttempts.inc({ status: 'success' });
		activeJwtTokens.inc();

		return c.json({ token: jwt });
	} catch (error) {
		authAttempts.inc({ status: 'failed' });
		throw error;
	}
};

// We connect to the system incrementally with each public key we verify.
// This is because the wallet connect might have multiple keys..
export const connectToPublicKey: Handler = async (c) => {
	try {
		// Read cookie from client
		const cookie = getCookie(c, JWT_COOKIE_NAME, 'host');

		// An unreadable cookie starts a fresh session.
		const addresses = cookie
			? await readCookieAddresses(cookie).catch(() => [])
			: [];
		const pubKeys =
			await getRegisteredPublicKeys(addresses);
		const isNewToken = pubKeys.length === 0;

		if (pubKeys.length >= MAX_SESSION_KEYS) {
			throw new ValidationError(
				`You cannot connect to more than ${MAX_SESSION_KEYS} addresses at the same time`,
			);
		}

		// Get the public key, signature, and expiry from the request body.
		const { signature, expiry } = await c.req.json();

		// Validate required fields
		if (!signature || !expiry) {
			return c.json(
				{ error: 'Missing required fields' },
				400,
			);
		}

		validateExpiry(expiry);

		const pubKey = await verifySignedMessage(
			signature,
			PersonalMessages.connect(expiry),
		);

		// If the public key is not already in the list, we add it.
		if (
			!pubKeys.some(
				(existingKey) =>
					existingKey.toSuiPublicKey() ===
					pubKey.toSuiPublicKey(),
			)
		) {
			pubKeys.push(pubKey);
		}

		// Register the keys first, since the cookie names only their addresses.
		await registerPublicKeys(pubKeys);

		// Set the cookie for the connected wallet address with the right expiration.
		setCookie(
			c,
			JWT_COOKIE_NAME,
			await issueJwt(
				{
					addresses: pubKeys.map((pubKey) =>
						pubKey.toSuiAddress(),
					),
				},
				'cookie',
			),
			{
				...COOKIE_OPTIONS,
				prefix: 'host',
				maxAge: 60 * 60 * 24 * 365, // 365 days
			},
		);

		authAttempts.inc({ status: 'success' });

		// Only increment token count if this is a new token
		if (isNewToken) {
			activeJwtTokens.inc();
		}

		return c.json({ success: true });
	} catch (error) {
		authAttempts.inc({ status: 'failed' });
		if (error instanceof CommonError) throw error;
		return c.json(
			{
				error:
					error instanceof ValidationError
						? error.message
						: 'Authentication failed',
			},
			500,
		);
	}
};

// Middleware to authenticate requests using JWT cookies
export const authMiddleware = async (
	c: Context,
	next: () => Promise<void>,
) => {
	// Check for authorization header.
	const authHeader = c.req.header('Authorization');
	let addresses: string[];
	try {
		// If `Authorization` header is set, we are authenticating using this instead of the cookie.
		if (authHeader) {
			const parts = authHeader.split(' ');
			if (parts.length !== 2)
				return c.text('Unauthorized', 401);
			if (parts[0] !== 'Bearer')
				return c.text('Unauthorized', 401);
			// `Authorization: Bearer <jwt>`
			const keys = await getPublicKeysFromScriptToken(
				parts[1],
			);
			// We only accept single-key jwt from Authorization.
			if (keys.length !== 1)
				return c.text('Unauthorized', 401);
			c.set('publicKeys', keys);
			return await next();
		}

		// Read cookie from client
		const cookie =
			getCookie(c, JWT_COOKIE_NAME, 'host') ??
			// Sessions issued before the prefix.
			getCookie(c, JWT_COOKIE_NAME);

		// If we have no cookie, we're unauthorized.
		if (!cookie) return c.text('Unauthorized', 401);

		addresses = await readCookieAddresses(cookie);
	} catch {
		return c.text('Unauthorized', 401);
	}

	// Outside the catch, so a failed lookup is a 500, not a sign-out.
	const keys = await getRegisteredPublicKeys(addresses);
	if (keys.length === 0) return c.text('Unauthorized', 401);

	c.set('publicKeys', keys);
	return await next();
};

const verifyJwt = async (
	jwt: string,
	subject: 'cookie' | 'script',
) =>
	(await jwtVerify(jwt, getJwtSecret(), { subject }))
		.payload;

// Cookies issued before addresses hold keys.
const readCookieAddresses = async (cookie: string) => {
	const payload = await verifyJwt(cookie, 'cookie');
	const addresses =
		(payload.addresses as string[] | undefined) ??
		(payload.publicKeys as string[]).map((pubKey) =>
			parsePublicKey(pubKey).toSuiAddress(),
		);
	if (addresses.length > MAX_SESSION_KEYS)
		throw new ValidationError(
			'The session cookie names too many addresses.',
		);
	return addresses;
};

const getPublicKeysFromScriptToken = async (
	token: string,
) => {
	const { publicKeys } = await verifyJwt(token, 'script');
	return (publicKeys as string[]).map((pubKey) =>
		parsePublicKey(pubKey),
	);
};

export const disconnect: Handler = async (c) => {
	deleteCookie(c, JWT_COOKIE_NAME, {
		...COOKIE_OPTIONS,
		prefix: 'host',
	});
	deleteCookie(c, JWT_COOKIE_NAME, COOKIE_OPTIONS);
	activeJwtTokens.dec();
	return c.json({ success: true });
};
