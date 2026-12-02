// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { bcs } from '@mysten/sui/bcs';
import { Transaction } from '@mysten/sui/transactions';
import { fromBase64 } from '@mysten/sui/utils';

import { content } from '../../app/src/content';
import { randomAddress } from '../support/chain';
import {
	APP_NAME,
	followFromApp,
	openApp,
	requestFromApp,
	serveApp,
} from '../support/connect';
import { test as base, expect } from '../support/fixtures';
import {
	executeProposal,
	sharedAccount,
} from '../support/new-proposal';
import { setupMultisig } from '../support/scenarios';

const COPY = content.connect;

// The origin of an app served for the test, on a port of its own.
const test = base.extend<{ appOrigin: string }>({
	appOrigin: async ({}, use) => {
		const app = await serveApp();
		await use(app.origin);
		await app.close();
	},
});

// As an app's `Transaction#toJSON` writes it: no sender, no gas.
const transferJson = (
	recipient: string,
	amount: number,
) => {
	const tx = new Transaction();
	const [coin] = tx.splitCoins(tx.gas, [amount]);
	tx.transferObjects([coin], recipient);
	return tx.toJSON();
};

test.describe('Pods Connect', () => {
	test('an app connects to a pod, asks for a transaction, and gets the result once the pod executes it', async ({
		createActor,
		createIdentity,
		chain,
		appOrigin,
	}) => {
		const { alice, multisig } = await sharedAccount(
			{ createActor, createIdentity, chain },
			1,
		);
		const app = await openApp(alice.context, appOrigin);

		// Connect: the window names the app by its origin and lists the pod.
		const connecting = await requestFromApp(app, {
			type: 'connect',
		});
		const connect = connecting.window;
		await expect(
			connect.getByTestId('connect-title'),
		).toHaveText(COPY.connect.title(appOrigin));
		await expect(
			connect.getByTestId('connect-app-name'),
		).toHaveText(COPY.appName(APP_NAME));
		// The request left the address bar.
		expect(new URL(connect.url()).hash).toBe('');
		const pod = connect.getByTestId('connect-pod');
		await expect(pod).toHaveAttribute(
			'data-address',
			multisig.address,
		);
		// The only pod is picked already.
		await expect(pod).toHaveAttribute('data-checked');
		await Promise.all([
			connect.waitForEvent('close'),
			connect.getByTestId('connect-submit').click(),
		]);

		const connected = await connecting.answer();
		expect(connected).toMatchObject({
			type: 'resolve',
			data: { type: 'connect' },
		});
		if (connected.type !== 'resolve') return;
		const session = connected.data.session!;
		// The claims the wallet adapter reads its account from.
		const claims = JSON.parse(
			Buffer.from(
				session.split('.')[1],
				'base64url',
			).toString(),
		);
		expect(claims.aud).toBe(appOrigin);
		expect(claims.payload.accounts).toEqual([
			{
				address: multisig.address,
				publicKey: expect.any(String),
				chains: ['sui:localnet'],
				features: ['sui:signAndExecuteTransaction'],
			},
		]);

		// The app asks its pod to execute a transfer.
		const recipient = randomAddress();
		const proposing = await requestFromApp(app, {
			type: 'sign-and-execute-transaction',
			transaction: await transferJson(recipient, 1_000_000),
			address: multisig.address,
			chain: 'sui:localnet',
			session,
		});
		const review = proposing.window;
		await expect(
			review.getByTestId('connect-title'),
		).toHaveText(COPY.propose.title(appOrigin));
		await expect(
			review.locator(
				`[data-testid="balance-change"][data-address="${recipient}"]`,
			),
		).toBeVisible();
		await review
			.getByTestId('proposal-title-input')
			.fill('Swap on Example');
		await review.getByTestId('connect-propose').click();

		// Answered as soon as the proposal exists, before it executes.
		const proposed = await proposing.answer();
		expect(proposed).toEqual({
			type: 'resolve',
			data: {
				type: 'sign-and-execute-transaction',
				bytes: expect.any(String),
				digest: expect.any(String),
				signature: '',
				effects: '',
			},
		});
		if (proposed.type !== 'resolve') return;
		const digest = proposed.data.digest!;
		expect(
			await followFromApp(app, digest, session),
		).toMatchObject({
			status: 200,
			body: { status: 'PENDING', execution: null },
		});

		// The window is now the proposal's page, which names the app.
		const proposal = review.getByTestId('proposal-page');
		await expect(proposal).toHaveAttribute(
			'data-digest',
			digest,
		);
		await expect(
			review.getByTestId('proposal-origin'),
		).toContainText(
			`${content.proposal.shared.requestedBy} ${appOrigin}`,
		);

		// Threshold 1: the proposer's signature is enough to execute.
		await executeProposal(review);

		const followed = await followFromApp(
			app,
			digest,
			session,
		);
		expect(followed).toMatchObject({
			status: 200,
			body: {
				status: 'SUCCESS',
				execution: {
					signature: expect.any(String),
					effects: expect.any(String),
				},
			},
		});
		const effects = bcs.TransactionEffects.parse(
			fromBase64(followed.body.execution!.effects),
		);
		expect(effects.V2?.transactionDigest).toBe(digest);
		expect(effects.V2?.status.$kind).toBe('Success');
		expect(await chain.balance(recipient)).toBe(1_000_000n);
	});

	test('a visitor who isn’t signed in connects a wallet and signs in inside the window, then sees the request', async ({
		createActor,
		createIdentity,
		appOrigin,
	}) => {
		// Alice has a pod, and this browser has neither her wallet's session nor a sign-in.
		const alice = await createActor('alice');
		const multisig = await setupMultisig({
			creator: alice,
			members: [createIdentity('bob')],
			threshold: 1,
		});
		const app = await openApp(alice.context, appOrigin);

		const connecting = await requestFromApp(app, {
			type: 'connect',
		});
		const window = connecting.window;
		// The request waits behind the same gates as any pod page.
		await expect(
			window.getByTestId('connect-wallet-prompt'),
		).toBeVisible();
		await expect(
			window.getByTestId('connect-step'),
		).toHaveCount(0);
		await window
			.getByTestId('connect-wallet-prompt')
			.getByTestId('connect-wallet-button')
			.click();
		await window
			.locator(
				`[data-testid="wallet-option"][data-wallet-name="${alice.walletName}"]`,
			)
			.click();
		await window.getByTestId('sign-in-button').click();

		await expect(
			window.getByTestId('connect-title'),
		).toHaveText(COPY.connect.title(appOrigin));
		await expect(
			window.getByTestId('connect-pod'),
		).toHaveAttribute('data-address', multisig.address);
		await Promise.all([
			window.waitForEvent('close'),
			window.getByTestId('connect-submit').click(),
		]);
		expect(await connecting.answer()).toMatchObject({
			type: 'resolve',
			data: { type: 'connect' },
		});
	});

	test('Cancel and Reject tell the app, and close the window', async ({
		createActor,
		createIdentity,
		chain,
		appOrigin,
	}) => {
		const { alice, multisig } = await sharedAccount(
			{ createActor, createIdentity, chain },
			2,
		);
		const app = await openApp(alice.context, appOrigin);

		const connecting = await requestFromApp(app, {
			type: 'connect',
		});
		await Promise.all([
			connecting.window.waitForEvent('close'),
			connecting.window
				.getByTestId('connect-cancel')
				.click(),
		]);
		expect(await connecting.answer()).toEqual({
			type: 'reject',
		});

		// Nothing was connected: the app has no session, and a made-up one is refused.
		const proposing = await requestFromApp(app, {
			type: 'sign-and-execute-transaction',
			transaction: await transferJson(randomAddress(), 1),
			address: multisig.address,
			chain: 'sui:localnet',
			session: 'not-a-session',
		});
		await expect(
			proposing.window.getByTestId(
				'connect-session-invalid',
			),
		).toHaveText(COPY.propose.sessionInvalid);
		await expect(
			proposing.window.getByTestId('connect-propose'),
		).toHaveCount(0);
		await Promise.all([
			proposing.window.waitForEvent('close'),
			proposing.window
				.getByTestId('connect-reject')
				.click(),
		]);
		expect(await proposing.answer()).toEqual({
			type: 'reject',
			reason: COPY.reasons.sessionInvalid,
		});
	});

	test('a pod signs no message, and the window says so', async ({
		createActor,
		createIdentity,
		chain,
		appOrigin,
	}) => {
		const { alice, multisig } = await sharedAccount(
			{ createActor, createIdentity, chain },
			2,
		);
		const app = await openApp(alice.context, appOrigin);

		const asking = await requestFromApp(app, {
			type: 'sign-personal-message',
			message: 'aGVsbG8=',
			address: multisig.address,
			chain: 'sui:localnet',
			session: 'any',
		});
		await expect(
			asking.window.getByTestId(
				'connect-problem-unsupported',
			),
		).toContainText(COPY.problems.unsupported.title);
		await Promise.all([
			asking.window.waitForEvent('close'),
			asking.window.getByTestId('connect-close').click(),
		]);
		expect(await asking.answer()).toEqual({
			type: 'reject',
			reason: COPY.reasons.unsupported,
		});
	});

	test('the window opened without an app has nothing to review', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');

		await alice.page.goto('/connect');

		await expect(
			alice.page.getByTestId('connect-problem-none'),
		).toContainText(COPY.problems.none.title);
	});
});
