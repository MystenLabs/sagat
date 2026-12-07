// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { Page } from '@playwright/test';

import { E2E } from '../support/env';
import { expect, test } from '../support/fixtures';
import {
	setupMultisig,
	setupProposal,
} from '../support/scenarios';

// Rewrites a real API response into data the app can't render.
async function corrupt<T>(
	page: Page,
	url: string,
	rewrite: (body: T) => unknown,
) {
	await page.route(url, async (route) => {
		const response = await route.fetch();
		await route.fulfill({
			response,
			json: rewrite(await response.json()),
		});
	});
}

test.describe('crash screens', () => {
	test('a page that fails to render shows a crash screen inside the shell, and recovers', async ({
		createActor,
		createIdentity,
		chain,
	}) => {
		const { bob, multisig, proposal } = await setupProposal(
			{
				createActor,
				createIdentity,
				chain,
			},
		);
		const { page } = bob;
		await bob.signIn();

		// The proposal page reads the node of the proposal's network.
		const proposalUrl = `${E2E.apiUrl}/v1/proposals/${proposal.digest}`;
		await corrupt<object>(page, proposalUrl, (body) => ({
			...body,
			network: 'broken',
		}));
		const openProposal = () =>
			page.goto(
				`/multisig/${multisig.address}/proposals/${proposal.digest}`,
			);

		const crashed = page.getByTestId('page-crashed');
		await openProposal();
		await expect(crashed).toBeVisible();
		await expect(
			page.getByTestId('nav-invitations'),
		).toBeVisible();

		// Leaving for another page clears the crash.
		await page.getByTestId('nav-invitations').click();
		await expect(
			page.getByTestId('invitations-page'),
		).toBeVisible();
		await expect(crashed).toBeHidden();

		await openProposal();
		await expect(crashed).toBeVisible();

		// Once the data is good again, retrying renders the page.
		await page.unroute(proposalUrl);
		await page.getByTestId('page-crashed-retry').click();
		await expect(
			bob.proposalPage(proposal.digest),
		).toBeVisible();
		await expect(crashed).toBeHidden();
	});

	test('a shell that fails to render shows the app crash screen, and a reload recovers', async ({
		createActor,
		createIdentity,
	}) => {
		const alice = await createActor('alice');
		const bob = createIdentity('bob');
		await setupMultisig({
			creator: alice,
			members: [bob],
			threshold: 1,
		});
		const { page } = alice;
		await alice.signIn();

		// The shell reads the session's addresses from this response.
		const authUrl = `${E2E.apiUrl}/auth/check`;
		await corrupt<object>(page, authUrl, (body) => ({
			...body,
			addresses: { broken: true },
		}));

		const crashed = page.getByTestId('app-crashed');
		await page.reload();
		await expect(crashed).toBeVisible();

		await page.unroute(authUrl);
		await page.getByTestId('app-crashed-reload').click();
		await expect(
			page.getByTestId('multisig-switcher'),
		).toBeVisible();
		await expect(crashed).toBeHidden();
	});
});
