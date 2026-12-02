// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { fromBase64 } from '@mysten/sui/utils';
import { publicKeyFromSuiBytes } from '@mysten/sui/verify';
import {
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test';
import { decodeJwt } from 'jose';

import {
	ApiTestFramework,
	buildTransfer,
	errorOf,
	newUser,
	type TestSession,
	type TestUser,
} from './framework/api-test-framework';
import {
	createTestApp,
	setupSharedTestEnvironment,
} from './setup/shared-test-setup';

setupSharedTestEnvironment();

const ORIGIN = 'https://dapp.example';

describe('apps using Pods as a web wallet', () => {
	let framework: ApiTestFramework;
	let session: TestSession;
	let users: TestUser[];
	let pod: Awaited<
		ReturnType<TestSession['createMultisig']>
	>;

	beforeEach(async () => {
		framework = new ApiTestFramework(await createTestApp());
		session = framework.createSession();
		users = [newUser(), newUser()];
		for (const user of users)
			await session.connectUser(user);
		pod = await session.createMultisig(users, 2, {
			name: 'Treasury',
			fund: true,
		});
		await session.acceptMultisig(users[1], pod.address);
	});

	const connect = (
		user = users[0],
		{
			accounts = [pod.address],
			origin = `${ORIGIN}/swap?x=1`,
		} = {},
	) =>
		session.client.createDappConnection({
			publicKey: user.publicKey,
			origin,
			appName: 'Example swap',
			accounts,
		});

	const propose = async (
		dappSession: string,
		{
			user = users[0],
			origin = ORIGIN,
			account = pod.address,
		} = {},
	) => {
		const transactionBytes = await buildTransfer(account);
		const { signature } =
			await user.keypair.signTransaction(
				fromBase64(transactionBytes),
			);
		return session.post('/v1/proposals?network=localnet', {
			accountAddress: account,
			transactionBytes,
			signature,
			description: 'From an app',
			dapp: { session: dappSession, origin },
		});
	};

	const verify = (
		token: string,
		{ origin = ORIGIN, address = pod.address } = {},
	) =>
		session.client.verifyDappSession({
			session: token,
			origin,
			address,
			network: 'localnet',
		});

	test('issues a session for the app’s origin, with the pod as a sign-and-execute account', async () => {
		const { session: token } = await connect();
		const claims = decodeJwt(token) as {
			aud: string;
			iss: string;
			sub: string;
			payload: { accounts: Record<string, unknown>[] };
		};

		expect(claims.aud).toBe(ORIGIN);
		expect(claims.iss).toBe('pods');
		expect(claims.sub).toBe(users[0].publicKey);
		const [account] = claims.payload.accounts;
		expect(account).toEqual({
			address: pod.address,
			publicKey: expect.any(String),
			label: 'Treasury',
			chains: expect.arrayContaining(['sui:localnet']),
			features: ['sui:signAndExecuteTransaction'],
		});
		// Flagged, as dApp Kit reads an account's key: it rebuilds the pod's address.
		expect(
			publicKeyFromSuiBytes(
				account.publicKey as string,
			).toSuiAddress(),
		).toBe(pod.address);
	});

	test('refuses pods the key does not sign for, keys that are not signed in, and plain http off localhost', async () => {
		const other = await session.createMultisig(
			[users[1], newUser()],
			1,
		);
		await expect(
			connect(users[0], { accounts: [other.address] }),
		).rejects.toMatchObject({ status: 403 });
		await expect(connect(newUser())).rejects.toMatchObject({
			status: 403,
		});
		await expect(
			connect(users[0], { origin: 'http://dapp.example' }),
		).rejects.toMatchObject({ status: 400 });

		const { session: token } = await connect(users[0], {
			origin: 'http://localhost:5180/app',
		});
		expect(decodeJwt(token).aud).toBe(
			'http://localhost:5180',
		);
	});

	test('verifies a session for its origin and pod only', async () => {
		const { session: token } = await connect();
		expect(
			await verify(token, {
				origin: `${ORIGIN}/somewhere`,
			}),
		).toMatchObject({
			appName: 'Example swap',
			origin: ORIGIN,
			publicKey: users[0].publicKey,
			account: { address: pod.address, label: 'Treasury' },
		});

		await expect(
			verify(token, { origin: 'https://evil.example' }),
		).rejects.toThrow('no longer valid');

		const unshared = await session.createMultisig(users, 1);
		await expect(
			verify(token, { address: unshared.address }),
		).rejects.toThrow('not shared');

		const missingAddress = await session.post(
			'/dapp/sessions/verify',
			{
				session: token,
				origin: ORIGIN,
				network: 'localnet',
			},
		);
		expect(missingAddress.status).toBe(400);
	});

	test('connecting the app again ends the session it had', async () => {
		const first = await connect();
		const second = await connect();

		await expect(verify(first.session)).rejects.toThrow(
			'no longer valid',
		);
		expect(await verify(second.session)).toMatchObject({
			connectionId: second.id,
		});
		expect(
			(await session.client.getDappConnections()).map(
				(connection) => connection.id,
			),
		).toEqual([second.id]);
	});

	test('records the app’s origin on a proposal made through its session', async () => {
		const { session: token, id } = await connect();
		const response = await propose(token);
		expect(response.status).toBe(201);
		const created = await response.json();
		expect(created.origin).toBe(ORIGIN);

		const proposal = await session.v1.getProposalByDigest(
			created.digest,
		);
		expect(proposal.origin).toBe(ORIGIN);

		const [connection] =
			await session.client.getDappConnections();
		expect(connection.id).toBe(id);
		expect(connection.lastUsedAt).not.toBeNull();
	});

	test('a proposal made in Pods has no origin', async () => {
		const created = await session.createProposal(
			users[0],
			pod.address,
			'localnet',
			await buildTransfer(pod.address),
			'From Pods',
		);
		expect(
			(await session.v1.getProposalByDigest(created.digest))
				.origin,
		).toBeNull();
	});

	test('refuses a proposal from another origin, another key, another pod, or a revoked session', async () => {
		const { session: token, id } = await connect();

		const wrongOrigin = await propose(token, {
			origin: 'https://evil.example',
		});
		expect(wrongOrigin.status).toBe(400);

		const wrongKey = await propose(token, {
			user: users[1],
		});
		expect(await errorOf(wrongKey)).toMatchObject({
			status: 400,
			body: {
				error: expect.stringContaining(
					'key that connected',
				),
			},
		});

		// users[0] signs for this pod too, but didn't share it with the app.
		const unshared = await session.createMultisig(
			users,
			1,
			{
				fund: true,
			},
		);
		const wrongPod = await propose(token, {
			account: unshared.address,
		});
		expect(await errorOf(wrongPod)).toMatchObject({
			status: 400,
			body: {
				error: expect.stringContaining('not shared'),
			},
		});

		await session.client.revokeDappConnection(id);
		const revoked = await propose(token);
		expect(revoked.status).toBe(400);
		expect(
			await session.client.getDappConnections(),
		).toEqual([]);
	});

	test('reports the execution to any origin once the proposal runs', async () => {
		const { session: token } = await connect();
		const created = await (await propose(token)).json();

		const pending = await session.request(
			`/dapp/proposals/${created.digest}/execution`,
			{ headers: { Origin: ORIGIN } },
		);
		expect(
			pending.headers.get('access-control-allow-origin'),
		).toBe('*');
		expect(await pending.json()).toEqual({
			status: 'pending',
			digest: created.digest,
		});

		await session.voteAndExecute(users, created.digest);

		const execution =
			await session.client.getDappProposalExecution(
				created.digest,
			);
		expect(execution).toEqual({
			status: 'success',
			digest: created.digest,
			bytes: created.transactionBytes,
			signature: expect.any(String),
			effects: expect.any(String),
		});
	});

	test('reports a cancelled proposal, and no proposal for an unknown digest', async () => {
		const { session: token } = await connect();
		const created = await (await propose(token)).json();
		await session.cancelProposal(users[0], created);

		expect(
			await session.client.getDappProposalExecution(
				created.digest,
			),
		).toEqual({
			status: 'cancelled',
			digest: created.digest,
		});

		await expect(
			session.client.getDappProposalExecution(
				'11111111111111111111111111111111',
			),
		).rejects.toMatchObject({ status: 404 });
	});
});
