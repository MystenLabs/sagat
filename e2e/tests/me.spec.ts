// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { content } from '../../app/src/content';
import { recordSignIns } from '../support/actor';
import { expect, test } from '../support/fixtures';

test.describe('your public key page', () => {
	test('shows the connected wallet’s key without signing in, and offers sign-in', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');
		const { page } = alice;
		const signIns = recordSignIns(page);

		await page.goto('/me');
		const prompt = page.getByTestId(
			'connect-wallet-prompt',
		);
		await expect(prompt).toBeVisible();
		await expect(prompt).toContainText(content.me.connect);
		await alice.connectWallet({ signIn: false });

		await expect(page.getByTestId('me-address')).toHaveText(
			alice.address,
		);
		await expect(
			page.getByTestId('me-key-type'),
		).toHaveText('Ed25519');
		await expect(
			page.getByTestId('me-public-key'),
		).toHaveText(alice.publicKey);
		// Connecting alone doesn't ask for the sign-in signature.
		expect(signIns).toHaveLength(0);

		const signIn = page.getByTestId('me-sign-in');
		await expect(signIn).toBeVisible();
		await expect(
			page.getByTestId('me-signed-in'),
		).toHaveCount(0);
		await signIn.getByTestId('me-sign-in-button').click();
		await expect(alice.walletMenuButton()).toHaveAttribute(
			'data-auth-state',
			'authenticated',
		);
		await expect(signIn).toHaveCount(0);
		await expect(
			page.getByTestId('me-signed-in'),
		).toBeVisible();
		expect(signIns).toHaveLength(1);
	});
});
