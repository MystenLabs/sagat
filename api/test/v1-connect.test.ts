// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	defaultExpiry,
	PersonalMessages,
} from '@mysten/sagat';
import { SagatV1Client } from '@mysten/sagat/v1';
import { bcs } from '@mysten/sui/bcs';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { Transaction } from '@mysten/sui/transactions';
import { fromBase64 } from '@mysten/sui/utils';
import {
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	setSystemTime,
	test,
} from 'bun:test';
import { eq } from 'drizzle-orm';
import { type Hono } from 'hono';
import { decodeJwt } from 'jose';

import { db } from '../src/db';
import {
	ProposalStatus,
	SchemaProposals,
} from '../src/db/schema';
import {
	ApiTestFramework,
	buildTransfer,
	errorOf,
	executeProposal,
	newUser,
	refusal,
	sign,
	signedBy,
	type TestSession,
	type TestUser,
} from './framework/api-test-framework';
import {
	createTestApp,
	setupSharedTestEnvironment,
} from './setup/shared-test-setup';
import { getLocalClient } from './setup/sui-network';

setupSharedTestEnvironment();
setDefaultTimeout(60_000);

const ORIGIN = 'https://app.example';
const OTHER_ORIGIN = 'https://other.example';
const DAY_MS = 24 * 60 * 60 * 1000;

describe('Pods Connect', () => {
	let app: Hono;
	let framework: ApiTestFramework;
	let session: TestSession;
	let users: TestUser[];
	let account: string;
	// As an app on another origin calls: its token, and no cookie.
	let asApp: SagatV1Client;

	beforeEach(async () => {
		app = await createTestApp();
		framework = new ApiTestFramework(app);
		const created =
			await framework.createFundedVerifiedMultisig(2, 2);
		({ session, users } = created);
		account = created.multisig.address;
		asApp = new SagatV1Client('', {
			fetch: async (url, init) =>
				app.request(url as string, init),
		});
	});

	const open = (origin = ORIGIN, address = account) =>
		session.v1.createAppSession(address, {
			origin,
			network: 'localnet',
		});

	const openRaw = (
		body: unknown,
		on: TestSession = session,
		address = account,
	) =>
		on.post(
			`/v1/accounts/${address}/app-sessions?network=localnet`,
			body,
		);

	const withBearer = (path: string, token: string) =>
		app.request(path, {
			headers: { Authorization: `Bearer ${token}` },
		});

	// A transfer the first signer proposes for the app.
	const proposeForApp = async (appSession?: string) => {
		const transactionBytes = await buildTransfer(account);
		return session.v1.createProposal({
			accountAddress: account,
			network: 'localnet',
			transactionBytes,
			signature: await signedBy(users[0], transactionBytes),
			description: 'Swap',
			appSession,
		});
	};

	describe('POST /v1/accounts/:address/app-sessions', () => {
		test('opens a session that names the origin and the account', async () => {
			const before = Date.now();
			const created = await open();

			expect(created).toEqual({
				session: expect.any(String),
				origin: ORIGIN,
				accounts: [
					{
						address: account,
						publicKey: expect.any(String),
						chains: ['sui:localnet'],
						features: ['sui:signAndExecuteTransaction'],
					},
				],
				expiresAt: expect.any(String),
			});
			// The key the account's address is derived from.
			expect(
				new MultiSigPublicKey(
					fromBase64(created.accounts[0].publicKey).slice(
						1,
					),
				).toSuiAddress(),
			).toBe(account);
			const lifetime =
				new Date(created.expiresAt).getTime() - before;
			expect(lifetime).toBeGreaterThan(29 * DAY_MS);
			expect(lifetime).toBeLessThanOrEqual(30 * DAY_MS);
		});

		test('the token carries the claims a window wallet session has', async () => {
			const created = await open();

			const claims = decodeJwt(created.session);
			expect(claims).toEqual({
				sub: 'app',
				iss: 'sui-pods',
				aud: ORIGIN,
				iat: expect.any(Number),
				exp: new Date(created.expiresAt).getTime() / 1000,
				payload: { accounts: created.accounts },
			});
		});

		test('labels the account with its name', async () => {
			const named = [newUser(), newUser()];
			const owner = await framework.connectedSession(
				...named,
			);
			const multisig = await owner.createMultisig(
				named,
				2,
				{
					name: 'Treasury',
				},
			);

			const created = await owner.v1.createAppSession(
				multisig.address,
				{ origin: ORIGIN, network: 'localnet' },
			);

			expect(created.accounts[0].label).toBe('Treasury');
		});

		test('needs a signed-in caller', async () => {
			expect(
				await errorOf(
					await openRaw(
						{ origin: ORIGIN },
						framework.createSession(),
					),
				),
			).toEqual({
				status: 401,
				body: { error: 'Unauthorized' },
			});
		});

		test('refuses a caller who does not sign for the account', async () => {
			const outsider =
				await framework.connectedSession(newUser());

			expect(
				await errorOf(
					await openRaw({ origin: ORIGIN }, outsider),
				),
			).toEqual({
				status: 403,
				body: {
					error:
						'You are not a signer of this account on this network.',
				},
			});
		});

		test('refuses a signer who has not accepted the account', async () => {
			const invited = newUser();
			const multisig = await session.createMultisig(
				[users[0], invited],
				1,
			);
			const invitedSession =
				await framework.connectedSession(invited);

			expect(
				await errorOf(
					await openRaw(
						{ origin: ORIGIN },
						invitedSession,
						multisig.address,
					),
				),
			).toEqual({
				status: 403,
				body: {
					error: 'You have not accepted this account.',
				},
			});
		});

		test('refuses an address that is no account like a non-signer', async () => {
			expect(
				await errorOf(
					await openRaw(
						{ origin: ORIGIN },
						session,
						users[0].address,
					),
				),
			).toEqual({
				status: 403,
				body: {
					error:
						'You are not a signer of this account on this network.',
				},
			});
		});

		test.each([
			['http://app.example', 'http off localhost'],
			['https://app.example/', 'a trailing slash'],
			['https://app.example/path', 'a path'],
			['https://APP.example', 'upper case'],
			['https://user@app.example', 'credentials'],
			['app.example', 'no scheme'],
			['null', 'an opaque origin'],
			[`https://${'a'.repeat(250)}.example`, 'too long'],
		])('refuses the origin %s (%s)', async (origin) => {
			expect(
				await errorOf(await openRaw({ origin })),
			).toEqual({
				status: 400,
				body: {
					error:
						'origin: The origin must be an https origin, or an http origin on localhost.',
				},
			});
		});

		test.each([
			'http://localhost:5173',
			'http://127.0.0.1:3000',
			'https://app.example:8443',
		])('accepts the origin %s', async (origin) => {
			expect((await open(origin)).origin).toBe(origin);
		});
	});

	describe('an app session and the other tokens', () => {
		test('an app session is no sign-in', async () => {
			const { session: token } = await open();

			for (const path of [
				'/v1/accounts?network=localnet',
				`/v1/accounts/${account}?network=localnet`,
				`/v1/proposals?network=localnet&accountAddress=${account}`,
				'/auth/check',
			])
				expect((await withBearer(path, token)).status).toBe(
					401,
				);
			// Nor does it open another app session.
			expect(
				(
					await app.request(
						`/v1/accounts/${account}/app-sessions?network=localnet`,
						{
							method: 'POST',
							headers: {
								Authorization: `Bearer ${token}`,
								'Content-Type': 'application/json',
							},
							body: JSON.stringify({
								origin: OTHER_ORIGIN,
							}),
						},
					)
				).status,
			).toBe(401);
		});

		test('an app session is no sign-in as a cookie either', async () => {
			const { session: token } = await open();

			for (const cookie of [
				`__Host-connected-wallet=${token}`,
				`connected-wallet=${token}`,
			])
				expect(
					(
						await app.request(
							'/v1/accounts?network=localnet',
							{ headers: { Cookie: cookie } },
						)
					).status,
				).toBe(401);
		});

		test('a script token is no app session', async () => {
			const expiry = defaultExpiry();
			const response = await app.request(
				'/auth/script-connect',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						signature: await sign(
							users[0],
							PersonalMessages.connect(expiry),
						),
						expiry,
					}),
				},
			);
			const { token } = (await response.json()) as {
				token: string;
			};

			expect(
				await errorOf(
					await withBearer('/v1/connect/session', token),
				),
			).toEqual({
				status: 401,
				body: { error: 'Unauthorized' },
			});
		});

		test('the signed-in cookie is no app session', async () => {
			expect(
				(await session.request('/v1/connect/session'))
					.status,
			).toBe(401);
			expect(
				(
					await session.request('/v1/connect/session', {
						headers: {
							Authorization: `Bearer ${session.cookie.split('=')[1]}`,
						},
					})
				).status,
			).toBe(401);
		});
	});

	describe('GET /v1/connect/session', () => {
		test('says what the session names', async () => {
			const created = await open();

			expect(
				await asApp.getAppSession(created.session),
			).toEqual({
				origin: ORIGIN,
				accounts: created.accounts,
				expiresAt: created.expiresAt,
			});
		});

		test.each([
			['no header', undefined],
			['another scheme', 'Basic abc'],
			['a token that is none', 'Bearer abc'],
			['two tokens', 'Bearer abc def'],
		])('refuses %s', async (_label, header) => {
			expect(
				await errorOf(
					await app.request('/v1/connect/session', {
						headers: header
							? { Authorization: header }
							: {},
					}),
				),
			).toEqual({
				status: 401,
				body: { error: 'Unauthorized' },
			});
		});

		test('refuses a token whose signature was changed', async () => {
			const { session: token } = await open();
			const [header, payload] = token.split('.');
			const forged = Buffer.from(
				JSON.stringify({
					...decodeJwt(token),
					aud: OTHER_ORIGIN,
				}),
			).toString('base64url');

			expect(
				(
					await withBearer(
						'/v1/connect/session',
						`${header}.${forged}.${token.split('.')[2]}`,
					)
				).status,
			).toBe(401);
			// The untouched token still reads.
			expect(payload).not.toBe(forged);
			expect(
				(await withBearer('/v1/connect/session', token))
					.status,
			).toBe(200);
		});

		test('refuses a session past its 30 days', async () => {
			const { session: token } = await open();

			setSystemTime(new Date(Date.now() + 31 * DAY_MS));
			try {
				expect(
					(await withBearer('/v1/connect/session', token))
						.status,
				).toBe(401);
			} finally {
				setSystemTime();
			}
		});

		test('answers any origin, without credentials', async () => {
			const { session: token } = await open();

			const response = await app.request(
				'/v1/connect/session',
				{
					headers: {
						Authorization: `Bearer ${token}`,
						Origin: ORIGIN,
					},
				},
			);

			expect(response.status).toBe(200);
			expect(
				response.headers.get('access-control-allow-origin'),
			).toBe('*');
			expect(
				response.headers.get(
					'access-control-allow-credentials',
				),
			).toBeNull();
		});

		test('lets any origin send the Authorization header', async () => {
			const response = await app.request(
				'/v1/connect/proposals/abc',
				{
					method: 'OPTIONS',
					headers: {
						Origin: ORIGIN,
						'Access-Control-Request-Method': 'GET',
						'Access-Control-Request-Headers':
							'authorization',
					},
				},
			);

			expect(response.status).toBe(204);
			expect(
				Object.fromEntries(
					[
						'access-control-allow-origin',
						'access-control-allow-methods',
						'access-control-allow-headers',
						'access-control-allow-credentials',
					].map((name) => [
						name,
						response.headers.get(name),
					]),
				),
			).toEqual({
				'access-control-allow-origin': '*',
				'access-control-allow-methods': 'GET,OPTIONS',
				'access-control-allow-headers': 'Authorization',
				'access-control-allow-credentials': null,
			});
		});

		test('every other route stays closed to other origins', async () => {
			for (const path of [
				'/v1/proposals',
				`/v1/accounts/${account}/app-sessions`,
				'/v1/connectx',
			]) {
				const response = await app.request(path, {
					method: 'OPTIONS',
					headers: {
						Origin: ORIGIN,
						'Access-Control-Request-Method': 'POST',
					},
				});
				expect(
					response.headers.get(
						'access-control-allow-origin',
					),
				).toBe('http://localhost:3000');
			}
		});
	});

	describe('POST /v1/proposals with an app session', () => {
		test('the proposal carries the app’s origin', async () => {
			const { session: token } = await open();

			const proposal = await proposeForApp(token);

			expect(proposal.origin).toBe(ORIGIN);
			expect(
				(
					await session.v1.getProposalByDigest(
						proposal.digest,
					)
				).origin,
			).toBe(ORIGIN);
			const list = await session.v1.getProposals({
				accountAddress: account,
				network: 'localnet',
			});
			expect(list.proposals.map((p) => p.origin)).toEqual([
				ORIGIN,
			]);
		});

		test('a proposal made without one has no origin', async () => {
			expect((await proposeForApp()).origin).toBeNull();
		});

		test('refuses a session that is not valid', async () => {
			expect(await refusal(proposeForApp('abc'))).toEqual({
				status: 400,
				message:
					'The app session is not valid or has expired.',
			});
			expect(
				await db.select().from(SchemaProposals),
			).toEqual([]);
		});

		test('refuses a session opened for another account', async () => {
			const other =
				await framework.createFundedVerifiedMultisig(2, 2);
			const { session: token } =
				await other.session.v1.createAppSession(
					other.multisig.address,
					{ origin: ORIGIN, network: 'localnet' },
				);

			expect(await refusal(proposeForApp(token))).toEqual({
				status: 400,
				message:
					'The app session does not cover this account on this network.',
			});
		});

		test('the session proposes nothing by itself: the signature is still checked', async () => {
			const { session: token } = await open();
			const transactionBytes = await buildTransfer(account);

			expect(
				await refusal(
					asApp.createProposal({
						accountAddress: account,
						network: 'localnet',
						transactionBytes,
						signature: await signedBy(
							newUser(),
							transactionBytes,
						),
						appSession: token,
					}),
				),
			).toEqual({
				status: 403,
				message:
					'You are not a signer of this account on this network.',
			});
		});
	});

	describe('GET /v1/connect/proposals/:digest', () => {
		test('a proposal that waits for signatures is pending', async () => {
			const { session: token } = await open();
			const proposal = await proposeForApp(token);

			expect(
				await asApp.getConnectProposal(
					proposal.digest,
					token,
				),
			).toEqual({
				digest: proposal.digest,
				status: 'PENDING',
				transactionBytes: proposal.transactionBytes,
				execution: null,
			});
		});

		test('a proposal with enough signatures that nobody executed is pending', async () => {
			const { session: token } = await open();
			const proposal = await proposeForApp(token);
			await session.voteOnProposal(
				users[1],
				proposal.digest,
				proposal.transactionBytes,
			);

			expect(
				await asApp.getConnectProposal(
					proposal.digest,
					token,
				),
			).toMatchObject({
				status: 'PENDING',
				execution: null,
			});
		});

		test('once executed, gives the signature and effects, and records the outcome', async () => {
			const { session: token } = await open();
			const proposal = await proposeForApp(token);
			const voted = await session.voteOnProposal(
				users[1],
				proposal.digest,
				proposal.transactionBytes,
			);
			// Executed on chain, and nobody tells the API.
			const executed = await executeProposal(
				voted,
				voted.signerSets[0],
			);

			const followed = await asApp.getConnectProposal(
				proposal.digest,
				token,
			);

			expect(followed).toEqual({
				digest: proposal.digest,
				status: 'SUCCESS',
				transactionBytes: proposal.transactionBytes,
				execution: {
					signature: executed.signatures[0],
					effects: expect.any(String),
				},
			});
			const effects = bcs.TransactionEffects.parse(
				fromBase64(followed.execution!.effects),
			);
			expect(effects.V2?.transactionDigest).toBe(
				proposal.digest,
			);
			expect(effects.V2?.status.$kind).toBe('Success');
			const [row] = await db
				.select()
				.from(SchemaProposals)
				.where(eq(SchemaProposals.digest, proposal.digest));
			expect(row.status).toBe(ProposalStatus.SUCCESS);
			expect(row.executedVia).toBe(account);
		});

		test('a transaction that failed on chain still gives its effects', async () => {
			const { session: token } = await open();
			// Splits off more than the pod holds: it executes, and fails.
			const { objects } = await getLocalClient().listCoins({
				owner: account,
			});
			const tx = new Transaction();
			tx.setSender(account);
			tx.setGasPayment(
				objects.map(({ objectId, version, digest }) => ({
					objectId,
					version,
					digest,
				})),
			);
			tx.setGasPrice(1000);
			tx.setGasBudget(10_000_000);
			const [coin] = tx.splitCoins(tx.gas, [
				objects.reduce(
					(total, { balance }) => total + BigInt(balance),
					1n,
				),
			]);
			tx.transferObjects([coin], account);
			const transactionBytes = (
				await tx.build()
			).toBase64();
			const proposal = await session.v1.createProposal({
				accountAddress: account,
				network: 'localnet',
				transactionBytes,
				signature: await signedBy(
					users[0],
					transactionBytes,
				),
				appSession: token,
			});
			const voted = await session.voteOnProposal(
				users[1],
				proposal.digest,
				proposal.transactionBytes,
			);
			const executed = await executeProposal(
				voted,
				voted.signerSets[0],
			);
			expect(executed.status.success).toBe(false);

			const followed = await asApp.getConnectProposal(
				proposal.digest,
				token,
			);

			expect(followed).toMatchObject({
				status: 'FAILURE',
				execution: { signature: executed.signatures[0] },
			});
			const effects = bcs.TransactionEffects.parse(
				fromBase64(followed.execution!.effects),
			);
			expect(effects.V2?.transactionDigest).toBe(
				proposal.digest,
			);
			expect(effects.V2?.status.$kind).toBe('Failure');
		});

		test('a cancelled proposal says so', async () => {
			const { session: token } = await open();
			const proposal = await proposeForApp(token);
			await session.cancelProposal(users[0], proposal);

			expect(
				await asApp.getConnectProposal(
					proposal.digest,
					token,
				),
			).toMatchObject({
				status: 'CANCELLED',
				execution: null,
			});
		});

		test('hides a proposal another app asked for', async () => {
			const { session: token } = await open();
			const { session: otherToken } =
				await open(OTHER_ORIGIN);
			const proposal = await proposeForApp(token);

			expect(
				await refusal(
					asApp.getConnectProposal(
						proposal.digest,
						otherToken,
					),
				),
			).toEqual({
				status: 404,
				message: 'The requested resource was not found.',
			});
		});

		test('hides the account’s own proposals', async () => {
			const { session: token } = await open();
			const proposal = await proposeForApp();

			expect(
				await refusal(
					asApp.getConnectProposal(proposal.digest, token),
				),
			).toMatchObject({ status: 404 });
		});

		test('hides the same app’s proposal on another account', async () => {
			const other =
				await framework.createFundedVerifiedMultisig(2, 2);
			const { session: otherToken } =
				await other.session.v1.createAppSession(
					other.multisig.address,
					{ origin: ORIGIN, network: 'localnet' },
				);
			const { session: token } = await open();
			const proposal = await proposeForApp(token);

			expect(
				await refusal(
					asApp.getConnectProposal(
						proposal.digest,
						otherToken,
					),
				),
			).toMatchObject({ status: 404 });
		});

		test('answers a digest it does not have as not found, and one that is none as invalid', async () => {
			const { session: token } = await open();
			// Never proposed.
			const digest = await Transaction.from(
				await buildTransfer(account),
			).getDigest();

			expect(
				await refusal(
					asApp.getConnectProposal(digest, token),
				),
			).toMatchObject({ status: 404 });
			expect(
				await errorOf(
					await withBearer(
						'/v1/connect/proposals/not-a-digest',
						token,
					),
				),
			).toEqual({
				status: 400,
				body: {
					error:
						'digest: The transaction digest provided is invalid.',
				},
			});
		});

		test('needs an app session', async () => {
			const { session: token } = await open();
			const proposal = await proposeForApp(token);

			// The signer's own cookie does not read it either.
			expect(
				(
					await session.request(
						`/v1/connect/proposals/${proposal.digest}`,
					)
				).status,
			).toBe(401);
		});
	});
});
