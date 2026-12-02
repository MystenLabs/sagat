// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Transaction } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { describe, expect, test } from 'vitest';

import {
	networkOfChain,
	originLabel,
	readAppTransaction,
	readRequest,
	sessionCovers,
	type ConnectRequest,
	type WindowRequest,
} from '../src/lib/connect';

const POD = normalizeSuiAddress('0xa1b7');
const OTHER = normalizeSuiAddress('0xbeef');
const ORIGIN = 'https://app.example';

const from = (
	payload: WindowRequest['payload'],
	overrides: Partial<WindowRequest> = {},
): WindowRequest => ({
	appUrl: `${ORIGIN}/swap?pair=sui-usdc`,
	appName: 'Example Swap',
	payload,
	...overrides,
});

const execute = (
	overrides: Partial<
		Extract<WindowRequest['payload'], { address: string }>
	> = {},
) =>
	from({
		type: 'sign-and-execute-transaction',
		transaction: '{"version":2}',
		address: POD,
		chain: 'sui:testnet',
		session: 'token',
		...overrides,
	});

describe('readRequest', () => {
	test('a connect request names the app by its origin', () => {
		expect(readRequest(from({ type: 'connect' }))).toEqual({
			kind: 'connect',
			origin: ORIGIN,
			appName: 'Example Swap',
		});
	});

	test('a transaction to execute becomes a proposal request', () => {
		expect(readRequest(execute())).toEqual({
			kind: 'propose',
			origin: ORIGIN,
			appName: 'Example Swap',
			transaction: '{"version":2}',
			address: POD,
			network: 'testnet',
			session: 'token',
		});
	});

	test('the pod’s address is read in lower case', () => {
		expect(
			readRequest(
				execute({
					address: `0x${POD.slice(2).toUpperCase()}`,
				}),
			),
		).toMatchObject({ kind: 'propose', address: POD });
	});

	test.each([
		'sign-transaction',
		'sign-personal-message',
	] as const)('%s is not something a pod does', (type) => {
		expect(readRequest(execute({ type }))).toEqual({
			kind: 'unsupported',
			origin: ORIGIN,
			appName: 'Example Swap',
		});
	});

	test.each([
		['http://app.example/', 'http off localhost'],
		['file:///home/app.html', 'a file'],
		['not a url', 'no URL'],
	])('refuses an app at %s (%s)', (appUrl) => {
		expect(
			readRequest(from({ type: 'connect' }, { appUrl })),
		).toEqual({ kind: 'invalid' });
	});

	test('accepts an app on localhost', () => {
		expect(
			readRequest(
				from(
					{ type: 'connect' },
					{ appUrl: 'http://localhost:5173/' },
				),
			),
		).toMatchObject({ origin: 'http://localhost:5173' });
	});

	test.each([
		[{ chain: 'sui:nowhere' }, 'a chain that is none'],
		[{ chain: 'testnet' }, 'a bare network name'],
		[{ address: '0xzz' }, 'an address that is none'],
		[{ address: '0xa1b7' }, 'a short address'],
		[{ transaction: undefined }, 'no transaction'],
		[{ transaction: '' }, 'an empty transaction'],
	])('refuses %o (%s)', (overrides) => {
		expect(readRequest(execute(overrides))).toEqual({
			kind: 'invalid',
		});
	});

	test('the app’s name loses hidden characters and is cut to 60', () => {
		const hidden = readRequest(
			from(
				{ type: 'connect' },
				{ appName: '  Sui\u202e Pods\u200b  ' },
			),
		);
		expect(hidden).toMatchObject({ appName: 'Sui Pods' });

		const long = readRequest(
			from(
				{ type: 'connect' },
				{ appName: 'a'.repeat(200) },
			),
		);
		expect(long).toMatchObject({ appName: 'a'.repeat(60) });
	});
});

describe('networkOfChain', () => {
	test.each([
		['sui:mainnet', 'mainnet'],
		['sui:testnet', 'testnet'],
		['sui:devnet', 'devnet'],
		['sui:localnet', 'localnet'],
		['sui:other', null],
		['mainnet', null],
		['', null],
	])('%s is %s', (chain, network) => {
		expect(networkOfChain(chain)).toBe(network);
	});
});

describe('sessionCovers', () => {
	const request = readRequest(execute()) as Extract<
		ConnectRequest,
		{ kind: 'propose' }
	>;
	const account = {
		address: POD,
		publicKey: '',
		chains: ['sui:mainnet', 'sui:testnet'],
		features: ['sui:signAndExecuteTransaction'],
	};

	test('the app’s own session for the pod on the network', () => {
		expect(
			sessionCovers(
				{ origin: ORIGIN, accounts: [account] },
				request,
			),
		).toBe(true);
	});

	test('not a session opened for another app', () => {
		expect(
			sessionCovers(
				{
					origin: 'https://other.example',
					accounts: [account],
				},
				request,
			),
		).toBe(false);
	});

	test('not a session for another pod', () => {
		expect(
			sessionCovers(
				{
					origin: ORIGIN,
					accounts: [{ ...account, address: OTHER }],
				},
				request,
			),
		).toBe(false);
	});

	test('not a session that leaves the network out', () => {
		expect(
			sessionCovers(
				{
					origin: ORIGIN,
					accounts: [
						{ ...account, chains: ['sui:mainnet'] },
					],
				},
				request,
			),
		).toBe(false);
	});

	test('not a session with no account', () => {
		expect(
			sessionCovers(
				{ origin: ORIGIN, accounts: [] },
				request,
			),
		).toBe(false);
	});
});

describe('readAppTransaction', () => {
	const transfer = (sender?: string) => {
		const tx = new Transaction();
		if (sender) tx.setSender(sender);
		const [coin] = tx.splitCoins(tx.gas, [1]);
		tx.transferObjects([coin], OTHER);
		return tx;
	};

	test('a transaction without a sender is the pod’s', async () => {
		const read = readAppTransaction(
			await transfer().toJSON(),
			POD,
		);

		expect(read.kind).toBe('ok');
		if (read.kind !== 'ok') return;
		expect(read.transaction.getData().sender).toBe(POD);
	});

	test('a transaction sent from the pod is kept', async () => {
		const read = readAppTransaction(
			await transfer(POD).toJSON(),
			POD,
		);

		expect(read.kind).toBe('ok');
	});

	test('a transaction sent from another address is refused', async () => {
		expect(
			readAppTransaction(
				await transfer(OTHER).toJSON(),
				POD,
			),
		).toEqual({ kind: 'wrong-sender' });
	});

	test('a transaction whose gas another address pays is refused', async () => {
		const tx = transfer(POD);
		tx.setGasOwner(OTHER);

		expect(
			readAppTransaction(await tx.toJSON(), POD),
		).toEqual({ kind: 'wrong-sender' });
	});

	test.each(['', 'not json', '{}', '{"version":9}'])(
		'refuses %j as unreadable',
		(json) => {
			expect(readAppTransaction(json, POD)).toEqual({
				kind: 'unreadable',
			});
		},
	);
});

describe('originLabel', () => {
	test('an https origin is shown without its scheme', () => {
		expect(originLabel('https://app.example')).toBe(
			'app.example',
		);
		expect(originLabel('https://app.example:8443')).toBe(
			'app.example:8443',
		);
	});

	test('a local origin keeps its scheme', () => {
		expect(originLabel('http://localhost:5173')).toBe(
			'http://localhost:5173',
		);
	});
});
