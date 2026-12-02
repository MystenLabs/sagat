// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from 'bun:test';

import { isAppOrigin, SagatV1Client } from '../src/v1';

describe('isAppOrigin', () => {
	test.each([
		'https://app.example',
		'https://app.example:8443',
		'https://sub.app.example',
		'http://localhost',
		'http://localhost:5173',
		'http://127.0.0.1:3000',
		'http://[::1]:3000',
	])('accepts %s', (origin) => {
		expect(isAppOrigin(origin)).toBe(true);
	});

	test.each([
		['http://app.example', 'http off this machine'],
		[
			'http://localhost.example',
			'a host that only starts like localhost',
		],
		['https://app.example/', 'a trailing slash'],
		['https://app.example/path', 'a path'],
		['https://app.example?q=1', 'a query'],
		['https://app.example#hash', 'a hash'],
		['https://user:pass@app.example', 'credentials'],
		['https://APP.example', 'upper case'],
		[
			'https://app.example:443',
			'the default port spelled out',
		],
		['app.example', 'no scheme'],
		['null', 'an opaque origin'],
		['file:///tmp/app.html', 'a file'],
		['chrome-extension://abcdef', 'an extension'],
		['', 'nothing'],
		[
			`https://${'a'.repeat(250)}.example`,
			'over 255 characters',
		],
	])('refuses %s (%s)', (origin) => {
		expect(isAppOrigin(origin)).toBe(false);
	});
});

describe('SagatV1Client and app sessions', () => {
	const recording = () => {
		const calls: { url: string; init: RequestInit }[] = [];
		const client = new SagatV1Client(
			'https://api.example',
			{
				fetch: async (url, init) => {
					calls.push({
						url: String(url),
						init: init ?? {},
					});
					return new Response(
						JSON.stringify({ error: 'stop here' }),
						{ status: 418 },
					);
				},
			},
		);
		return { calls, client };
	};

	test('an app session goes as a bearer token, without the caller’s cookie', async () => {
		const { calls, client } = recording();

		await client
			.getConnectProposal('DIGEST/1', 'token')
			.catch(() => undefined);
		await client
			.getAppSession('token')
			.catch(() => undefined);

		expect(
			calls.map(({ url, init }) => ({
				url,
				credentials: init.credentials,
				headers: init.headers,
			})),
		).toEqual([
			{
				url: 'https://api.example/v1/connect/proposals/DIGEST%2F1',
				credentials: 'omit',
				headers: { Authorization: 'Bearer token' },
			},
			{
				url: 'https://api.example/v1/connect/session',
				credentials: 'omit',
				headers: { Authorization: 'Bearer token' },
			},
		]);
	});

	test('opening a session is the signed-in caller’s request', async () => {
		const { calls, client } = recording();

		await client
			.createAppSession('0xacc', {
				origin: 'https://app.example',
				network: 'testnet',
			})
			.catch(() => undefined);

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(
			'https://api.example/v1/accounts/0xacc/app-sessions?network=testnet',
		);
		expect(calls[0].init).toMatchObject({
			method: 'POST',
			credentials: 'include',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				origin: 'https://app.example',
			}),
		});
	});

	test('the other requests still carry the cookie and no Authorization', async () => {
		const { calls, client } = recording();

		await client
			.getAccounts('testnet')
			.catch(() => undefined);

		expect(calls[0].init.credentials).toBe('include');
		expect(calls[0].init.headers).toEqual({});
	});
});
