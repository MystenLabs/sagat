// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { RpcError } from '@mysten/sui/grpc';
import {
	afterAll,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';

import { rpcRequestErrors } from '../src/metrics';
import {
	ApiTestFramework,
	errorOf,
	signedBy,
} from './framework/api-test-framework';
import { metricValue, rpcCalls } from './setup/rpc-calls';
import { offlineTransfer } from './setup/v1-proposals';

setDefaultTimeout(30_000);

// How many chain identifier reads the node has received.
let serviceInfoRequests = 0;
let serviceInfoRequested = Promise.withResolvers<void>();

// A node that takes every request and never answers.
const server = Bun.serve({
	port: 0,
	idleTimeout: 0,
	fetch: (request) => {
		if (
			request.url.endsWith('LedgerService/GetServiceInfo')
		) {
			serviceInfoRequests++;
			serviceInfoRequested.resolve();
			serviceInfoRequested = Promise.withResolvers<void>();
		}
		return new Promise<Response>(() => {});
	},
});
afterAll(() => server.stop(true));

// The app reads this on load; restore it for this worker's other files.
const previousRpcUrl = process.env.SUI_RPC_URL_localnet;
process.env.SUI_RPC_URL_localnet = `http://127.0.0.1:${server.port}`;
const { createTestApp, setupSharedTestEnvironment } =
	await import('./setup/shared-test-setup');
const { getSuiClient } =
	await import('../src/utils/client');
if (previousRpcUrl === undefined)
	delete process.env.SUI_RPC_URL_localnet;
else process.env.SUI_RPC_URL_localnet = previousRpcUrl;

setupSharedTestEnvironment();

const timeouts = async (method: string) =>
	(await metricValue(rpcRequestErrors, {
		network: 'localnet',
		method,
		error_type: 'timeout',
	})) ?? 0;

test('a legacy write whose node read outlasts the deadline is refused with a 503 and counted as a timeout', async () => {
	const framework = new ApiTestFramework(
		await createTestApp(),
	);
	const { session, users, multisig } =
		await framework.createVerifiedMultisig(2, 2);
	const transactionBytes = await offlineTransfer(
		multisig.address,
	);
	const before = await timeouts('getObjects');

	expect(
		await errorOf(
			await session.post('/proposals', {
				multisigAddress: multisig.address,
				network: 'localnet',
				transactionBytes,
				signature: await signedBy(
					users[0]!,
					transactionBytes,
				),
			}),
		),
	).toEqual({
		status: 503,
		body: {
			error: `The signers of account ${multisig.address} on localnet could not be checked. Please try again.`,
		},
	});
	expect(await timeouts('getObjects')).toBe(before + 1);
});

test('node calls that outlast the deadline reject with DEADLINE_EXCEEDED and are counted', async () => {
	const methods = [
		'getChainIdentifier',
		'getCurrentSystemState',
	] as const;
	const before = await Promise.all(
		methods.map(async (method) => [
			await timeouts(method),
			await rpcCalls(method),
		]),
	);
	const client = getSuiClient('localnet');

	const results = await Promise.allSettled([
		client.getChainIdentifier(),
		client.getCurrentSystemState(),
	]);

	for (const result of results) {
		expect(result.status).toBe('rejected');
		const { reason } = result as PromiseRejectedResult;
		expect(reason).toBeInstanceOf(RpcError);
		expect((reason as RpcError).code).toBe(
			'DEADLINE_EXCEEDED',
		);
	}
	expect(
		await Promise.all(
			methods.map(async (method) => [
				await timeouts(method),
				await rpcCalls(method),
			]),
		),
	).toEqual(before.map(([t, c]) => [t! + 1, c! + 1]));
});

test('a chain identifier read that timed out is read from the node again instead of joining the hung request', async () => {
	const client = getSuiClient('localnet');
	await client.getChainIdentifier().catch(() => {});
	const before = serviceInfoRequests;

	// A call made while the timed-out request is being dropped joins it and fails at once.
	for (
		let attempt = 0;
		serviceInfoRequests === before && attempt < 100;
		attempt++
	)
		await Promise.race([
			client.getChainIdentifier().catch(() => {}),
			serviceInfoRequested.promise,
			Bun.sleep(10),
		]);

	expect(serviceInfoRequests).toBe(before + 1);
});
