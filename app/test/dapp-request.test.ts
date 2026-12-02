// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from 'vitest';

import {
	forgetDappRequestUrl,
	parseDappRequest,
	requestNetwork,
} from '../src/lib/dapp-request';

const APP_URL = 'https://dapp.example/swap';
const REQUEST_ID = '9f1c3a52-6a8e-4d1f-9b51-0c2d7e3f4a10';

const encode = (value: unknown) =>
	encodeURIComponent(btoa(JSON.stringify(value)));

const hashFor = () =>
	encode({
		version: '1',
		requestId: REQUEST_ID,
		appUrl: APP_URL,
		appName: 'Example swap',
		payload: { type: 'connect' },
	});

let opener: { postMessage: ReturnType<typeof vi.fn> };
let close: ReturnType<typeof vi.fn>;
let replaceState: ReturnType<typeof vi.fn>;

beforeEach(() => {
	opener = { postMessage: vi.fn() };
	close = vi.fn();
	replaceState = vi.fn();
	vi.stubGlobal('window', {
		opener,
		close,
		location: {
			pathname: '/dapp-request',
			search: '',
			hash: `#${hashFor()}`,
		},
		history: { state: { idx: 0 }, replaceState },
	});
});

const message = (payload: unknown) => ({
	id: REQUEST_ID,
	source: 'web-wallet-channel',
	payload,
	version: '1',
});
afterEach(() => vi.unstubAllGlobals());

describe('parseDappRequest', () => {
	test('answers the app that opened the window, at its origin, once', () => {
		const parsed = parseDappRequest(hashFor());
		if (parsed.kind !== 'ok') throw new Error(parsed.kind);
		expect(parsed.origin).toBe('https://dapp.example');

		const proposed = {
			type: 'sign-and-execute-transaction-proposed',
			digest: 'D1',
			statusUrl: 'https://api.example/execution',
		} as const;
		parsed.reply.sendProposed(proposed);
		expect(close).not.toHaveBeenCalled();
		// Later answers only close the window.
		parsed.reply.reject('late');

		expect(opener.postMessage).toHaveBeenCalledTimes(1);
		expect(opener.postMessage).toHaveBeenCalledWith(
			message({ type: 'resolve', data: proposed }),
			APP_URL,
		);
		expect(close).toHaveBeenCalledTimes(1);
	});

	test('closing with an answer sends it, then closes the window', () => {
		const parsed = parseDappRequest(hashFor());
		if (parsed.kind !== 'ok') throw new Error(parsed.kind);

		parsed.reply.close({
			type: 'resolve',
			data: { type: 'connect', session: 'token' },
		});

		expect(opener.postMessage).toHaveBeenCalledWith(
			message({
				type: 'resolve',
				data: { type: 'connect', session: 'token' },
			}),
			APP_URL,
		);
		expect(close).toHaveBeenCalledTimes(1);
	});

	test('needs the window an app opened, and a readable request', () => {
		expect(parseDappRequest('not-a-request').kind).toBe(
			'invalid',
		);
		vi.stubGlobal('window', { opener: null });
		expect(parseDappRequest(hashFor()).kind).toBe(
			'no-opener',
		);
	});
});

test('forgetDappRequestUrl drops the request from the address bar', () => {
	forgetDappRequestUrl();
	expect(replaceState).toHaveBeenCalledWith(
		{ idx: 0 },
		'',
		'/dapp-request',
	);
});

test('requestNetwork accepts the networks Pods supports', () => {
	expect(requestNetwork('sui:testnet')).toBe('testnet');
	expect(requestNetwork('sui:mainnet')).toBe('mainnet');
	expect(requestNetwork('sui:devnet')).toBeNull();
	expect(requestNetwork('other:testnet')).toBeNull();
});
