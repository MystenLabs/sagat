// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import type { Route } from '@playwright/test';

import { LocalStorageKeys } from '../../app/src/lib/localStorageKeys';
import {
	isSignInRequest,
	recordSignIns,
} from '../support/actor';
import { E2E } from '../support/env';
import { expect, test } from '../support/fixtures';

test.describe('wallet sign-in', () => {
	test('a zkLogin account is refused before the wallet is asked to sign, and can disconnect', async ({
		createActor,
	}) => {
		const zoe = await createActor('zoe', { zkLogin: true });

		await zoe.page.goto('/');
		await zoe.connectWallet({ signIn: false });

		const refusal = zoe.page.getByTestId(
			'unsupported-account-no-other',
		);
		await expect(refusal).toContainText(
			'zkLogin accounts aren’t supported yet',
		);
		await expect(
			zoe.page.getByTestId('sign-in-button'),
		).toHaveCount(0);
		expect(
			await zoe.page.evaluate(
				() => window.__e2eWallet!.signRequests,
			),
		).toBe(0);

		await zoe.page
			.getByTestId('unsupported-account-disconnect')
			.click();
		await expect(
			zoe.page.getByTestId('connect-wallet-prompt'),
		).toBeVisible();
	});

	test('beside a zkLogin account, the card points to the menu, where only the other account can sign in', async ({
		createActor,
	}) => {
		const zoe = await createActor('zoe', {
			zkLogin: true,
			otherAccounts: ['zoe-savings'],
		});
		const [savings] = zoe.otherAccounts;
		const { page } = zoe;

		await page.goto('/');
		await zoe.connectWallet({ signIn: false });
		await expect(
			page.getByTestId('unsupported-account-switch'),
		).toBeVisible();

		await zoe.openWalletMenu();
		await expect(
			page
				.locator(
					'[data-testid="wallet-account"][data-current="true"]',
				)
				.getByTestId('wallet-account-unsupported'),
		).toBeVisible();
		await expect(
			page.getByTestId('wallet-account-sign'),
		).toHaveCount(1);

		await zoe.signInAccount(savings);
		expect(
			await page.evaluate(
				() => window.__e2eWallet!.signRequests,
			),
		).toBe(1);
	});

	test('signs in with a wallet signature and keeps the session across reloads', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');

		await alice.signIn();
		await expect(
			alice.page.getByTestId('dashboard-empty'),
		).toBeVisible();

		// The restore holds the layout: the connect prompt never shows.
		await alice.page.addInitScript(() => {
			new MutationObserver(() => {
				if (
					document.querySelector(
						'[data-testid="connect-wallet-prompt"]',
					)
				) {
					(window as { sawPrompt?: boolean }).sawPrompt =
						true;
				}
			}).observe(document, {
				childList: true,
				subtree: true,
			});
		});
		await alice.page.reload();
		await expect(alice.walletMenuButton()).toHaveAttribute(
			'data-auth-state',
			'authenticated',
		);
		await expect(
			alice.page.getByTestId('dashboard-empty'),
		).toBeVisible();
		expect(
			await alice.page.evaluate(
				() => (window as { sawPrompt?: boolean }).sawPrompt,
			),
		).toBeUndefined();

		// Without the cookie the wallet comes back, and the card signs in.
		await alice.context.clearCookies();
		await alice.page.reload();
		await expect(
			alice.page.getByTestId('auth-prompt'),
		).toBeVisible();
		await alice.page.getByTestId('sign-in-button').click();
		await expect(alice.walletMenuButton()).toHaveAttribute(
			'data-auth-state',
			'authenticated',
		);
	});

	test('disconnecting ends the API session', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');
		await alice.signIn();

		await alice.openWalletMenu();
		await alice.page
			.getByTestId('disconnect-button')
			.click();
		await expect(
			alice.page.getByTestId('connect-wallet-prompt'),
		).toBeVisible();
		await expect(
			alice.toast('Wallet disconnected'),
		).toBeVisible();

		// Reconnecting signs in again: the session cookie is gone.
		const connectRequest =
			alice.page.waitForRequest(isSignInRequest);
		await alice.connectWallet();
		await connectRequest;
	});

	test('signing in or out in one tab updates the other open tabs', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');
		await alice.page.goto('/');
		await alice.connectWallet({ signIn: false });

		// The second tab restores the wallet, without a session.
		const other = await alice.context.newPage();
		await other.goto('/');
		const otherMenu = alice.walletMenuButton(other);
		await expect(
			other.getByTestId('auth-prompt'),
		).toBeVisible();

		await alice.page.getByTestId('sign-in-button').click();
		await expect(otherMenu).toHaveAttribute(
			'data-auth-state',
			'authenticated',
		);
		await expect(
			other.getByTestId('dashboard-empty'),
		).toBeVisible();

		await alice.openWalletMenu();
		await alice.page
			.getByTestId('disconnect-button')
			.click();
		await expect(
			other.getByTestId('connect-wallet-prompt'),
		).toBeVisible();
		await expect(otherMenu).toHaveCount(0);
	});

	test('a failed API sign-out still disconnects the wallet, without the success toast', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');
		await alice.signIn();

		await alice.page.route(
			`${E2E.apiUrl}/auth/disconnect`,
			(route) => route.abort('connectionrefused'),
		);
		await alice.openWalletMenu();
		await alice.page
			.getByTestId('disconnect-button')
			.click();
		await expect(
			alice.toast('Disconnect failed'),
		).toBeVisible();
		await expect(
			alice.page.getByTestId('connect-wallet-prompt'),
		).toBeVisible();
		await expect(
			alice.toast('Wallet disconnected'),
		).toHaveCount(0);
	});

	test('a valid session cookie signs the wallet in without a new signature', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');
		const { page } = alice;
		await alice.signIn();

		// Only the cookie is left: the wallet has to be connected again.
		await page.evaluate(
			(key) => localStorage.removeItem(key),
			LocalStorageKeys.WalletSession,
		);
		await page.reload();
		await expect(
			page.getByTestId('connect-wallet-prompt'),
		).toBeVisible();

		const signIns = recordSignIns(page);
		await alice.connectWallet();
		expect(signIns).toHaveLength(0);
	});

	test('a declined signature or connection leaves the app signed out', async ({
		createActor,
	}) => {
		const alice = await createActor('alice', {
			declineSign: true,
		});
		const { page } = alice;
		const prompt = page.getByTestId(
			'connect-wallet-prompt',
		);
		const declined = alice.declinedLine();

		await test.step('a declined signature keeps the wallet, signed out', async () => {
			await page.goto('/');
			await prompt
				.getByTestId('connect-wallet-button')
				.click();
			await alice.walletOption().click();

			// Connecting only connects: the card now asks to sign in.
			const signInButton = page.getByTestId(
				'sign-in-button',
			);
			await expect(
				page.getByTestId('auth-prompt'),
			).toBeVisible();
			await signInButton.click();
			await expect(declined).toBeVisible();
			await expect(declined).toHaveAttribute(
				'data-wallet',
				E2E.walletName,
			);
			await expect(
				alice.walletMenuButton(),
			).toHaveAttribute(
				'data-auth-state',
				'unauthenticated',
			);

			// The wallet comes back on reload, still without a session.
			await page.reload();
			await expect(
				page.getByTestId('auth-prompt'),
			).toBeVisible();
			await expect(
				alice.walletMenuButton(),
			).toHaveAttribute(
				'data-auth-state',
				'unauthenticated',
			);
		});

		await test.step('Sign in is the retry after a decline', async () => {
			await page.evaluate(() => {
				window.__e2eWallet!.declineSign = false;
			});
			await page.getByTestId('sign-in-button').click();
			await expect(
				alice.walletMenuButton(),
			).toHaveAttribute('data-auth-state', 'authenticated');
		});

		await test.step('a declined connection is reported the same way', async () => {
			await alice.openWalletMenu();
			await page.getByTestId('disconnect-button').click();
			await expect(prompt).toBeVisible();
			await page.evaluate(() => {
				window.__e2eWallet!.declineConnect = true;
			});

			await page
				.getByTestId('app-header')
				.getByTestId('connect-wallet-button')
				.filter({ visible: true })
				.click();
			await alice.walletOption().click();
			await expect(declined).toHaveAttribute(
				'data-wallet',
				E2E.walletName,
			);
			await expect(
				page.getByTestId('connect-retry'),
			).toBeVisible();
			await expect(
				page.getByTestId('wallet-menu-button'),
			).toHaveCount(0);
			expect(
				await page.evaluate(
					(key) => localStorage.getItem(key),
					LocalStorageKeys.WalletSession,
				),
			).toBeNull();

			// Nothing is left to restore.
			await page.reload();
			await expect(prompt).toBeVisible();
			await expect(
				page.getByTestId('wallet-reconnecting'),
			).toHaveCount(0);
		});
	});

	test('a wallet that fails to sign shows its reason, and signing in again works', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');
		const { page } = alice;
		const reason = 'This account is locked.';
		await page.goto('/');
		await alice.connectWallet({ signIn: false });

		await page.evaluate((reason) => {
			window.__e2eWallet!.failSign = reason;
		}, reason);
		await page.getByTestId('sign-in-button').click();
		await expect(alice.declinedLine()).toHaveText(reason);

		await page.evaluate(() => {
			window.__e2eWallet!.failSign = undefined;
		});
		await page.getByTestId('sign-in-button').click();
		await expect(alice.walletMenuButton()).toHaveAttribute(
			'data-auth-state',
			'authenticated',
		);
	});

	test('closing the WalletConnect modal leaves the picker free for another wallet', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');
		const { page } = alice;
		const prompt = page.getByTestId(
			'connect-wallet-prompt',
		);
		const openPicker = () =>
			prompt.getByTestId('connect-wallet-button').click();
		const modal = page.getByTestId('w3m-modal-card');

		await page.goto('/');
		// A second pick reopens the modal the first one left unanswered.
		for (let pick = 0; pick < 2; pick++) {
			await openPicker();
			await alice.walletOption('Wallet Connect').click();
			await expect(modal).toBeVisible();
			await page.getByTestId('w3m-header-close').click();
			await expect(modal).toBeHidden();
		}

		await openPicker();
		await alice.walletOption().click();
		await expect(
			page.getByTestId('sign-in-button'),
		).toBeEnabled();
	});

	test("a saved session that can't be restored falls back to the connect prompt", async ({
		createActor,
	}) => {
		const alice = await createActor('alice', {
			failRestore: true,
		});
		const { page } = alice;
		const prompt = page.getByTestId(
			'connect-wallet-prompt',
		);
		const reconnecting = page.getByTestId(
			'wallet-reconnecting',
		);

		// Reloads with `session` saved and expects the connect prompt within
		// the restore budget (kit timeout 2s, layout hold capped at 3s).
		const reloadWithSession = async (session: string) => {
			await page.evaluate(
				([key, value]) => localStorage.setItem(key, value),
				[LocalStorageKeys.WalletSession, session],
			);
			await page.reload();
			await expect(reconnecting).toBeAttached();
			await expect(prompt).toBeVisible({ timeout: 4000 });
			await expect(reconnecting).toHaveCount(0);
		};

		await page.goto('/');
		await expect(prompt).toBeVisible();

		// A wallet that isn't installed: the kit gives up after its timeout.
		await reloadWithSession('nope:0x1');

		// The installed wallet, for an address it doesn't hold, and its silent
		// reconnect throws: the kit stays in `reconnecting` for good, so only
		// the 3s cap lets the prompt show.
		const stranger = new Ed25519Keypair().toSuiAddress();
		await reloadWithSession(
			`${E2E.walletName}:${stranger}:`,
		);
	});

	test('an unreachable API shows a retry state instead of asking for a signature', async ({
		createActor,
	}) => {
		const alice = await createActor('alice');
		await alice.signIn();

		const apiRoutes = `${E2E.apiUrl}/**`;
		await alice.page.route(apiRoutes, (route) =>
			route.abort('connectionrefused'),
		);
		await alice.page.reload();

		await expect(
			alice.page.getByTestId('api-unreachable'),
		).toBeVisible();
		await expect(
			alice.page.getByTestId('auth-prompt'),
		).toHaveCount(0);

		// The wallet menu doesn't offer a signature that would only fail.
		await alice.openWalletMenu();
		await expect(
			alice.page.getByTestId('disconnect-button'),
		).toBeVisible();
		await expect(
			alice.page.getByTestId('wallet-account-sign'),
		).toHaveCount(0);
		await alice.closeWalletMenu();

		await alice.page.unroute(apiRoutes);
		await alice.page
			.getByTestId('api-retry-button')
			.click();

		await expect(alice.walletMenuButton()).toHaveAttribute(
			'data-auth-state',
			'authenticated',
		);
		await expect(
			alice.page.getByTestId('dashboard-empty'),
		).toBeVisible();
		await expect(
			alice.page.getByTestId('api-unreachable'),
		).toHaveCount(0);
	});

	test('a check made offline shows the retry state, and reconnecting re-checks', async ({
		createActor,
	}) => {
		const alice = await createActor('alice', {
			otherAccounts: ['alice-savings'],
		});
		const [savings] = alice.otherAccounts;
		await alice.signIn();

		// A new account starts a fresh check while the browser is offline.
		await alice.context.setOffline(true);
		await alice.switchAccount(savings);
		await expect(
			alice.page.getByTestId('api-unreachable'),
		).toBeVisible();
		await expect(
			alice.page.getByTestId('auth-prompt'),
		).toHaveCount(0);

		// Coming back online re-checks on its own.
		await alice.context.setOffline(false);
		await expect(
			alice.page.getByTestId('auth-prompt'),
		).toBeVisible();
	});

	test('a failed refetch keeps a signed-in user on the dashboard, and withholds signing until a check succeeds', async ({
		createActor,
	}) => {
		const alice = await createActor('alice', {
			otherAccounts: ['alice-savings'],
		});
		const [savings] = alice.otherAccounts;
		// A fake clock lets the test run past the 5 minutes after which
		// React Query evicts unused cache entries. Request timeouts keep
		// real time, so a held check stays held.
		await alice.installFakeClock();
		await alice.signIn();

		let failedChecks = 0;
		let holdChecks = false;
		const heldChecks: Route[] = [];
		await alice.page.route(
			`${E2E.apiUrl}/auth/check`,
			(route) => {
				if (holdChecks) {
					heldChecks.push(route);
					return;
				}
				failedChecks++;
				return route.abort('connectionrefused');
			},
		);

		// React Query refetches on visibilitychange (its focus signal).
		await alice.page.evaluate(() =>
			window.dispatchEvent(new Event('visibilitychange')),
		);
		// The first attempt and its one retry.
		await expect.poll(() => failedChecks).toBe(2);

		// Opening the menu waits for a render after the failure settled.
		await alice.openWalletMenu();
		await expect(alice.walletMenuButton()).toHaveAttribute(
			'data-auth-state',
			'authenticated',
		);
		await expect(
			alice.page.getByTestId('dashboard-empty'),
		).toBeVisible();
		await expect(
			alice.page.getByTestId('api-unreachable'),
		).toHaveCount(0);

		// Other accounts stay listed, but signing one in would only fail.
		await expect(
			alice.walletAccount(savings.address),
		).toBeVisible();
		await expect(
			alice.page.getByTestId('wallet-account-sign'),
		).toHaveCount(0);
		await alice.closeWalletMenu();

		// The outage holds for another account too, while its re-check
		// hangs.
		holdChecks = true;
		await alice.switchAccount(savings);
		await expect
			.poll(() => heldChecks.length)
			.toBeGreaterThan(0);
		await expect(
			alice.page.getByTestId('api-unreachable'),
		).toBeVisible();
		await expect(
			alice.page.getByTestId('auth-prompt'),
		).toHaveCount(0);
		await alice.openWalletMenu();
		await expect(
			alice.page.getByTestId('wallet-account-sign'),
		).toHaveCount(0);
		await alice.closeWalletMenu();

		// Once a check gets through, signing is back.
		await Promise.all(
			heldChecks.map((route) => route.continue()),
		);
		await expect(
			alice.page.getByTestId('auth-prompt'),
		).toBeVisible();
		await expect(
			alice.page.getByTestId('api-unreachable'),
		).toHaveCount(0);

		// Evicting unused cache entries doesn't bring the outage back, even
		// while the next check hangs.
		const held = heldChecks.length;
		await alice.switchAccount(alice);
		await expect
			.poll(() => heldChecks.length)
			.toBeGreaterThan(held);
		await alice.page.clock.fastForward('06:00');
		await alice.openWalletMenu();
		await expect(
			alice
				.walletAccount(savings.address)
				.getByTestId('wallet-account-sign'),
		).toBeVisible();
	});
});
