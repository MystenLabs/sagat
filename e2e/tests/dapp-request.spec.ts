// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Transaction } from '@mysten/sui/transactions';
import { type Page } from '@playwright/test';

import { randomAddress } from '../support/chain';
import { E2E } from '../support/env';
import { expect, test } from '../support/fixtures';
import { setupMultisig } from '../support/scenarios';

// An app on its own origin that uses Pods as its wallet. Its wallet adapter
// opens Pods with the request in the hash and listens for the answer.
const APP_ORIGIN = 'http://localhost:5199';
const APP_NAME = 'Example swap';

type Answer = {
	source: string;
	payload: {
		type: 'resolve' | 'reject';
		data?: Record<string, string>;
	};
};

/** Serves the app's page, which records what Pods posts back to it. */
async function openApp(page: Page) {
	const appOrigin = new URL(E2E.appUrl).origin;
	await page.route(`${APP_ORIGIN}/**`, (route) =>
		route.fulfill({
			contentType: 'text/html',
			body: `<!doctype html><title>${APP_NAME}</title><script>
				window.answers = [];
				addEventListener('message', (event) => {
					if (event.origin === ${JSON.stringify(appOrigin)}) window.answers.push(event.data);
				});
			</script>`,
		}),
	);
	await page.goto(`${APP_ORIGIN}/`);
}

/** Opens Pods' window with a request, the way a wallet adapter does. */
async function openPods(app: Page, payload: unknown) {
	const request = {
		version: '1',
		requestId: crypto.randomUUID(),
		appUrl: `${APP_ORIGIN}/`,
		appName: APP_NAME,
		payload,
	};
	const url = `${E2E.appUrl}/dapp-request#${encodeURIComponent(
		Buffer.from(JSON.stringify(request)).toString('base64'),
	)}`;
	const [pods] = await Promise.all([
		app.context().waitForEvent('page'),
		app.evaluate((url) => window.open(url, '_blank'), url),
	]);
	return pods;
}

async function nextAnswer(app: Page, count: number) {
	await expect
		.poll(() =>
			app.evaluate(
				() =>
					(window as unknown as { answers: [] }).answers
						.length,
			),
		)
		.toBe(count);
	const answers = await app.evaluate(
		() =>
			(window as unknown as { answers: Answer[] }).answers,
	);
	return answers[count - 1];
}

test('an app connects a pod, then proposes a transaction from it', async ({
	createActor,
	createIdentity,
	chain,
}) => {
	const alice = await createActor('alice');
	const bob = createIdentity('bob');
	const pod = await setupMultisig({
		creator: alice,
		members: [bob],
		threshold: 2,
		name: 'Treasury',
	});
	await chain.fund(pod.address);
	await alice.signIn();

	const app = await alice.context.newPage();
	await openApp(app);

	// Connect: Alice shares the pod.
	const connectWindow = await openPods(app, {
		type: 'connect',
	});
	await expect(
		connectWindow.getByTestId('dapp-request-from'),
	).toContainText(APP_ORIGIN);
	// The request leaves the address bar once read.
	await expect
		.poll(() => new URL(connectWindow.url()).hash)
		.toBe('');
	await connectWindow
		.locator(
			`[data-testid="dapp-connect-pod"][data-address="${pod.address}"]`,
		)
		.click();
	await connectWindow
		.getByTestId('dapp-connect-confirm')
		.click();
	const connected = await nextAnswer(app, 1);
	expect(connected.payload).toMatchObject({
		type: 'resolve',
		data: { type: 'connect', session: expect.any(String) },
	});
	await expect
		.poll(() => connectWindow.isClosed())
		.toBe(true);

	// Propose: the app's transaction becomes a proposal from the pod.
	const transaction = new Transaction();
	const [coin] = transaction.splitCoins(
		transaction.gas,
		[1_000_000],
	);
	transaction.transferObjects([coin], randomAddress());
	const proposeWindow = await openPods(app, {
		type: 'sign-and-execute-transaction',
		transaction: await transaction.toJSON(),
		address: pod.address,
		chain: 'sui:localnet',
		session: connected.payload.data!.session,
	});
	await expect(
		proposeWindow.getByTestId('transaction-preview-result'),
	).toHaveAttribute('data-result', 'success');
	await expect(
		proposeWindow.getByTestId('review-back'),
	).toHaveCount(0);
	await proposeWindow.getByTestId('review-submit').click();

	const progress =
		proposeWindow.getByTestId('dapp-proposed');
	await expect(progress).toHaveAttribute(
		'data-status',
		'PENDING',
	);
	await expect(
		progress.getByTestId('weight-bar'),
	).toHaveAttribute('data-current-weight', '1');

	const proposed = await nextAnswer(app, 2);
	expect(proposed.payload).toMatchObject({
		type: 'resolve',
		data: {
			type: 'sign-and-execute-transaction-proposed',
			digest: expect.any(String),
			statusUrl: expect.stringContaining('/execution'),
		},
	});
	const { digest, statusUrl } = proposed.payload.data!;
	// The app follows it at the status URL, without credentials.
	expect(await (await fetch(statusUrl)).json()).toEqual({
		status: 'pending',
		digest,
	});

	// In Pods, the proposal names the app by its origin.
	await alice.page.goto(
		`/multisig/${pod.address}/proposals/${digest}`,
	);
	await expect(
		alice.page.getByTestId('proposal-origin'),
	).toHaveAttribute('data-origin', APP_ORIGIN);
});
