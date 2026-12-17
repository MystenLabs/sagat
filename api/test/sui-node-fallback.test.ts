// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { toBase58 } from '@mysten/sui/utils';
import {
	afterAll,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';

import {
	rpcRequestDuration,
	rpcRequestErrors,
} from '../src/metrics';
import {
	ApiTestFramework,
	buildTransfer,
	signedBy,
} from './framework/api-test-framework';
import { loadWithEnv } from './setup/load-with-env';
import { metricValue } from './setup/rpc-calls';
import {
	getLocalClient,
	LOCALNET_RPC_URL,
} from './setup/sui-network';

setDefaultTimeout(30_000);

const UNREACHABLE = 'http://127.0.0.1:1';

// A node that takes every request and never answers.
const hung = Bun.serve({
	port: 0,
	idleTimeout: 0,
	fetch: () => new Promise<Response>(() => {}),
});
// A node that counts the requests it gets.
let counted = 0;
const counting = Bun.serve({
	port: 0,
	fetch: () => {
		counted++;
		return new Response(null, { status: 503 });
	},
});
afterAll(() => {
	hung.stop(true);
	counting.stop(true);
});

const {
	createTestApp,
	setupSharedTestEnvironment,
	setAliases,
	createSuiClient,
} = await loadWithEnv(
	{
		SUI_RPC_URL_localnet: UNREACHABLE,
		SUI_RPC_FALLBACK_URL_localnet: LOCALNET_RPC_URL,
	},
	async () => ({
		...(await import('./setup/shared-test-setup')),
		...(await import('./setup/acting-sets')),
		...(await import('../src/utils/client')),
	}),
);

setupSharedTestEnvironment();

const calls = async (method: string, endpoint: string) =>
	(await metricValue(
		rpcRequestDuration,
		{ network: 'localnet', method, endpoint },
		'rpc_request_duration_seconds_count',
	)) ?? 0;

const timeouts = async (method: string) =>
	(await metricValue(rpcRequestErrors, {
		network: 'localnet',
		method,
		endpoint: 'primary',
		error_type: 'timeout',
	})) ?? 0;

test('a request whose primary node cannot be reached is served by the fallback', async () => {
	const framework = new ApiTestFramework(
		await createTestApp(),
	);
	const { session, users, multisig } =
		await framework.createFundedVerifiedMultisig(2, 1);
	// Fresh, so the check for a changed account reads nothing.
	await setAliases(multisig.address, 'localnet', [
		multisig.address,
	]);
	const transactionBytes = await buildTransfer(
		multisig.address,
	);
	const before = await calls('getObjects', 'fallback');

	const response = await session.post('/proposals', {
		multisigAddress: multisig.address,
		network: 'localnet',
		transactionBytes,
		signature: await signedBy(users[0]!, transactionBytes),
	});

	expect(response.status).toBe(201);
	expect(await calls('getObjects', 'fallback')).toBe(
		before + 1,
	);
});

test('a call the primary node does not answer in time is served by the fallback', async () => {
	const client = createSuiClient(
		'localnet',
		`http://127.0.0.1:${hung.port}`,
		LOCALNET_RPC_URL,
	);
	const before = await timeouts('getChainIdentifier');

	expect(await client.getChainIdentifier()).toEqual(
		await getLocalClient().getChainIdentifier(),
	);
	expect(await timeouts('getChainIdentifier')).toBe(
		before + 1,
	);
});

test('an error the primary node answers with is not sent to the fallback', async () => {
	const client = createSuiClient(
		'localnet',
		LOCALNET_RPC_URL,
		`http://127.0.0.1:${counting.port}`,
	);
	const before = counted;

	await expect(
		client.getTransaction({
			digest: toBase58(
				crypto.getRandomValues(new Uint8Array(32)),
			),
		}),
	).rejects.toThrow('not found');
	expect(counted).toBe(before);
});
