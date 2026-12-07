// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type {
	AccountDetails,
	Proposal,
} from '@mysten/sagat/v1';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MIST_PER_SUI } from '@mysten/sui/utils';
import {
	expect,
	test,
	type Browser,
	type Page,
} from '@playwright/test';

import {
	Actor,
	serveFullnodeLocally,
} from '../support/actor';
import { Chain, SUI_TYPE } from '../support/chain';
import {
	addSigners,
	nameMultisig,
	setThreshold,
} from '../support/create-wizard';
import { E2E } from '../support/env';
import { Identity } from '../support/identity';
import {
	chooseType,
	executeProposal,
	expectSimulation,
	fillTransfer,
	reviewTransfer,
} from '../support/new-proposal';
import { isCreateRequest } from '../support/requests';
import {
	acceptInvitation,
	addAlias,
	addProposer,
	bothSign,
	multisigAddressOf,
	multisigPublicKeyOf,
	proposeTransfer,
	setupMultisig,
	signInViaApi,
	signProposal,
} from '../support/scenarios';

const OUT_DIR = fileURLToPath(
	new URL(
		'../../docs/public/screenshots/',
		import.meta.url,
	),
);

// The same keys as the app's dev wallet: sha256("sagat-demo:<name>").
function demoKeypair(name: string) {
	return Ed25519Keypair.fromSecretKey(
		createHash('sha256')
			.update(`sagat-demo:${name}`)
			.digest(),
	);
}

function person(name: string, label: string) {
	return new Identity(label, demoKeypair(name));
}

// Alex's demo wallet on Mainnet, served by the local full node, in the light theme.
async function demoActor(
	browser: Browser,
	key: string,
	otherAccounts: Identity[] = [],
) {
	const you = await Actor.create(
		browser,
		'Alex',
		demoKeypair(key),
		otherAccounts,
		{
			network: 'mainnet',
			walletName: 'Demo Wallet',
		},
	);
	await serveFullnodeLocally(you.context, 'mainnet');
	await you.context.addInitScript(() =>
		localStorage.setItem('theme', 'light'),
	);
	return you;
}

// Wider for the wallets and tools shots, so full addresses fit on one line.
const WIDE = { width: 1600, height: 900 };
// Tall enough for the whole Transaction Signer card without scrolling.
const WIDE_TALL = { ...WIDE, height: 1208 };

// As tall as the page, so a long page shows whole from the top.
async function fitHeight(page: Page) {
	await page.setViewportSize(WIDE);
	const height = await page.evaluate(() => {
		window.scrollTo(0, 0);
		return document.documentElement.scrollHeight;
	});
	await page.setViewportSize({ ...WIDE, height });
}

// Switches theme as the picker does from another tab, via next-themes' storage listener.
async function setTheme(
	page: Page,
	theme: 'light' | 'dark',
) {
	await page.evaluate(async (theme) => {
		localStorage.setItem('theme', theme);
		window.dispatchEvent(
			new StorageEvent('storage', {
				key: 'theme',
				newValue: theme,
			}),
		);
		const root = document.documentElement;
		while (
			!root.classList.contains(theme) ||
			root.style.colorScheme !== theme
		)
			await new Promise(requestAnimationFrame);
		await new Promise(requestAnimationFrame);
		await new Promise(requestAnimationFrame);
	}, theme);
}

// Waits for fonts, parks pointer and focus, hides toasts; writes light and `-dark` shots.
async function shoot(page: Page, name: string) {
	await page.evaluate(async () => {
		await document.fonts.ready;
		(document.activeElement as HTMLElement | null)?.blur();
	});
	await page.mouse.move(0, 0);
	const options = {
		animations: 'disabled',
		caret: 'hide',
		style:
			'[data-sonner-toaster] { display: none !important; }',
	} as const;
	await page.screenshot({
		...options,
		path: `${OUT_DIR}${name}.png`,
	});
	await setTheme(page, 'dark');
	await page.screenshot({
		...options,
		path: `${OUT_DIR}${name}-dark.png`,
	});
	await setTheme(page, 'light');
}

test('getting started', async ({ browser }) => {
	const chain = new Chain();
	const maya = person('maya', 'Maya');
	const daniel = person('daniel', 'Daniel');
	const tomas = person('tomas', 'Tomás');
	const hana = person('hana', 'Hana');
	const backup = person('alex-backup', 'Backup');
	for (const someone of [maya, daniel, tomas, hana])
		await signInViaApi(someone);

	const you = await demoActor(browser, 'you', [backup]);
	const { page } = you;

	await test.step('connect a wallet', async () => {
		await page.goto('/');
		await expect(
			page.getByTestId('connect-wallet-prompt'),
		).toBeVisible();
	});

	await test.step('sign in', async () => {
		await page
			.getByTestId('app-header')
			.getByTestId('connect-wallet-button')
			.filter({ visible: true })
			.click();
		await you.walletOption().click();
		const signIn = page.getByTestId('sign-in-button');
		await expect(signIn).toBeVisible();
		await expect(page.getByRole('dialog')).toHaveCount(0);
		await shoot(page, 'sign-in');
		await signIn.click();
		await expect(you.walletMenuButton()).toHaveAttribute(
			'data-auth-state',
			'authenticated',
		);
	});

	const treasuryMembers = [
		{ identity: you },
		{ identity: maya },
		{ identity: daniel },
	];
	const treasury = multisigAddressOf(treasuryMembers, 2);

	await test.step('create an account', async () => {
		await page.getByTestId('create-first-multisig').click();
		await nameMultisig(page, 'Team Treasury');
		await addSigners(page, [
			{ label: 'Maya', key: maya.address },
			{ label: 'Daniel', key: daniel.address },
		]);
		await setThreshold(page, 2);
		await expect(
			page.getByTestId('create-preview-address'),
		).toHaveText(treasury);
		// Scroll just enough to show the threshold field whole.
		await page
			.getByTestId('create-threshold')
			.evaluate((input) => {
				input.style.scrollMarginBottom = '32px';
				input.scrollIntoView({ block: 'end' });
			});
		await shoot(page, 'create-signers');

		await page.getByTestId('create-continue').click();
		await expect(
			page.getByTestId('create-review-address'),
		).toHaveText(treasury);

		await page.getByTestId('create-submit').click();
		await expect(
			page.getByTestId('created-banner'),
		).toBeVisible();
		await page.getByTestId('multisig-tab-signers').click();
		await expect(
			you.memberItem(maya.address),
		).toHaveAttribute('data-status', 'pending');
		await shoot(page, 'account-created');
	});

	await test.step('an invitation', async () => {
		const grants = await setupMultisig({
			creator: maya,
			members: [daniel, you],
			threshold: 2,
			name: 'Grants Committee',
			labels: ['Maya', 'Daniel', null],
			accept: false,
		});
		await acceptInvitation(daniel, grants.address);

		await page.getByTestId('nav-invitations').click();
		const card = you.invitationCard(grants.address);
		await expect(card).toBeVisible();

		await card
			.getByTestId('invitation-toggle-details')
			.click();
		await expect(
			page.getByTestId('invitation-review'),
		).toBeVisible();
		await shoot(page, 'invitation-review');
		await page.keyboard.press('Escape');
		await expect(
			page.getByTestId('invitation-review'),
		).toHaveCount(0);
	});

	await test.step('propose a transfer', async () => {
		await acceptInvitation(maya, treasury);
		await acceptInvitation(daniel, treasury);
		// One coin, so the preview shows a plain gas fee, not a merge rebate.
		await chain.fundWithCoins(treasury, {
			count: 1,
			amount: 500n * MIST_PER_SUI,
		});

		await page.goto(`/multisig/${treasury}`);
		await page.getByTestId('new-proposal-button').click();
		await expect(
			page.getByTestId('type-step'),
		).toBeVisible();
		await shoot(page, 'new-proposal-type');

		await chooseType(page, 'transfer');
		await fillTransfer(page, {
			coinType: SUI_TYPE,
			amount: '25',
			recipient: hana.address,
		});
		await reviewTransfer(page);
		await expectSimulation(page, 'success');
		await shoot(page, 'new-proposal-review');
	});

	await test.step('sign and execute', async () => {
		const proposal = await proposeTransfer(chain, maya, {
			multisigAddress: treasury,
			recipient: tomas.address,
			amount: 40n * MIST_PER_SUI,
			description: 'Pay the design retainer',
			network: 'mainnet',
		});
		await page.goto(
			`/multisig/${treasury}/proposals/${proposal.digest}`,
		);
		const proposalPage = you.proposalPage(proposal.digest);
		await expect(proposalPage).toHaveAttribute(
			'data-status',
			'pending',
		);
		await expectSimulation(page, 'success');
		await expect(
			page.getByTestId('execute-after-signing'),
		).toBeChecked();
		await shoot(page, 'proposal-sign');

		await page.getByTestId('sign-proposal-button').click();
		await expect(proposalPage).toHaveAttribute(
			'data-status',
			'executed',
		);
		await shoot(page, 'proposal-executed');
	});

	await page.setViewportSize(WIDE);

	await test.step('the wallet menu', async () => {
		await you.openWalletMenu();
		await expect(
			page
				.getByTestId('wallet-account')
				.filter({ visible: true }),
		).toHaveCount(2);
		await expect(
			you
				.walletAccount(backup.address)
				.getByTestId('wallet-account-sign'),
		).toBeVisible();
		await shoot(page, 'wallet-menu');
		await you.closeWalletMenu();
	});

	const transferBytes = await chain.buildSuiTransfer({
		sender: treasury,
		recipient: hana.address,
		amount: 5n * MIST_PER_SUI,
	});

	await test.step('the signature analyzer', async () => {
		const signatures = await Promise.all(
			[you, maya].map((signer) =>
				signer.signTransaction(transferBytes),
			),
		);
		const combined = multisigPublicKeyOf(
			treasuryMembers,
			2,
		).combinePartialSignatures(signatures);

		await page.goto('/tools/signature-analyzer');
		await page
			.getByTestId('signature-input')
			.fill(combined);
		const details = page.getByTestId('multisig-details');
		await expect(details).toHaveAttribute(
			'data-address',
			treasury,
		);
		await expect(
			details.locator('[data-signed="true"]'),
		).toHaveCount(2);
		await shoot(page, 'signature-analyzer');
	});

	await test.step('the transaction signer', async () => {
		await page.setViewportSize(WIDE_TALL);
		await page.goto('/tools/sign');
		await expect(you.walletMenuButton()).toHaveAttribute(
			'data-auth-state',
			'authenticated',
		);
		await page
			.getByTestId('transaction-data-input')
			.fill(transferBytes);
		await expectSimulation(page, 'success');
		await expect(
			page.getByTestId('sign-note'),
		).toContainText('Team Treasury');
		await expect(
			page.getByTestId('sign-and-execute-button'),
		).toBeDisabled();
		await shoot(page, 'transaction-signer');
	});

	await you.context.close();
});

test('external proposers', async ({ browser }) => {
	// Keys of its own, so the shot doesn't depend on the other tests.
	const maya = person('proposers-maya', 'Maya');
	const tomas = person('proposers-tomas', 'Tomás');
	const payments = person('payments-service', 'Payments');
	const payroll = person('payroll-service', 'Payroll');

	const you = await demoActor(browser, 'proposers-you');
	const { page } = you;
	await page.setViewportSize(WIDE);

	const pod = await setupMultisig({
		creator: you,
		members: [maya, tomas],
		threshold: 2,
		name: 'Operations',
		labels: ['Alex', 'Maya', 'Tomás'],
	});
	await addProposer(maya, pod.address, payments.address);
	await addProposer(you, pod.address, payroll.address);

	// Hides payroll's signed add, as for a proposer added before signatures were kept.
	await page.route(
		`${E2E.apiUrl}/v1/accounts/${pod.address}?*`,
		async (route) => {
			const response = await route.fetch();
			const account =
				(await response.json()) as AccountDetails;
			await route.fulfill({
				response,
				json: {
					...account,
					proposers: account.proposers.map((p) =>
						p.address === payroll.address
							? { ...p, event: null }
							: p,
					),
				},
			});
		},
	);

	await you.signIn();
	await page.goto(`/multisig/${pod.address}`);
	await page.getByTestId('multisig-tab-signers').click();
	const card = page.getByTestId('proposers-card');
	const proposer = (address: string) =>
		card.locator(
			`[data-testid="proposer-item"][data-address="${address}"]`,
		);
	await expect(proposer(payments.address)).toHaveAttribute(
		'data-status',
		'verified',
	);
	await expect(proposer(payroll.address)).toHaveAttribute(
		'data-status',
		'unverified',
	);
	await expect(
		proposer(payroll.address).getByTestId(
			'reconfirm-proposer-button',
		),
	).toBeVisible();
	await card.scrollIntoViewIfNeeded();
	await shoot(page, 'proposers-card');

	await you.context.close();
});

test('other signer sets', async ({ browser }) => {
	const chain = new Chain();
	const maya = person('signer-sets-maya', 'Maya');
	const outside = person('signer-sets-outside', 'Outside');

	const you = await demoActor(browser, 'signer-sets-you');
	const { page } = you;
	await page.setViewportSize(WIDE);

	const pod = await setupMultisig({
		creator: you,
		members: [maya],
		threshold: 2,
		name: 'Reserve',
		labels: ['Alex', 'Maya'],
	});
	await chain.fund(pod.address);
	// An alias made outside Pods, before the API first reads the alias set.
	await addAlias(
		chain,
		bothSign(you, maya),
		outside.address,
	);

	await you.signIn();
	await page.goto(`/multisig/${pod.address}/signers`);
	const card = page.getByTestId('other-signer-sets');
	await card
		.getByTestId('other-signer-sets-toggle')
		.click();
	await expect(
		card.getByTestId('other-signer-set'),
	).toHaveAttribute('data-address', outside.address);
	await card.scrollIntoViewIfNeeded();
	await shoot(page, 'other-signer-sets');

	await you.context.close();
});

test('signer changes', async ({ browser }) => {
	const chain = new Chain();
	const maya = person('signer-changes-maya', 'Maya');
	const daniel = person('signer-changes-daniel', 'Daniel');
	const priya = person('signer-changes-priya', 'Priya');

	const you = await demoActor(
		browser,
		'signer-changes-you',
	);
	const { page } = you;
	await page.setViewportSize(WIDE);

	const pod = await setupMultisig({
		creator: you,
		members: [maya, daniel],
		threshold: 2,
		name: 'Team Treasury',
		labels: ['Alex', 'Maya', 'Daniel'],
	});
	await chain.fund(pod.address);

	await you.signIn();
	const members = `/multisig/${pod.address}/signers`;
	const card = page.getByTestId('signers-card');
	const created = () =>
		page.waitForResponse((response) =>
			isCreateRequest(response.request()),
		);

	await test.step('enable signer changes', async () => {
		await page.goto(members);
		const enable = card.getByTestId(
			'enable-signer-changes',
		);
		await expect(enable).toBeVisible();
		await expect(
			card.getByTestId('signer-changes-not-enabled'),
		).toContainText('Mainnet');
		await card.scrollIntoViewIfNeeded();
		await shoot(page, 'signer-changes-enable');

		const proposal = created();
		await enable.click();
		await signProposal(
			maya,
			(await (await proposal).json()) as Proposal,
		);
		await page.reload();
		await executeProposal(page);
	});

	await test.step('make a change', async () => {
		await page.goto(members);
		await page
			.locator(
				`[data-testid="member-item"][data-address="${daniel.address}"]`,
			)
			.getByTestId('signer-menu')
			.click();
		await page.getByTestId('signer-menu-remove').click();
		await page.getByTestId('change-add-signer').click();
		await page
			.getByTestId('create-signer-key')
			.last()
			.fill(priya.publicKey);
		await page
			.getByTestId('create-signer-label')
			.last()
			.fill('Priya');
		await page.getByTestId('change-review').click();
		await expect(
			page.getByTestId('change-review-step'),
		).toContainText(pod.address);
		await expect(
			page.getByTestId('review-expiry'),
		).toBeVisible();
		await expect(
			page.getByTestId('review-submit'),
		).toBeEnabled();
		await fitHeight(page);
		await shoot(page, 'signer-change-review');
		await page.setViewportSize(WIDE);
	});

	await test.step('sign and execute', async () => {
		const proposal = created();
		await page.getByTestId('review-submit').click();
		const { digest } = (await (
			await proposal
		).json()) as Proposal;
		const proposalPage = you.proposalPage(digest);
		await expect(proposalPage).toHaveAttribute(
			'data-status',
			'pending',
		);
		await expect(
			page.getByTestId('signer-change-changes'),
		).toBeVisible();
		await expect(
			page.getByTestId('execute-proposal-button'),
		).toHaveCount(0);
		await expectSimulation(page, 'success');
		await fitHeight(page);
		await shoot(page, 'signer-change-proposal');
	});

	await you.context.close();
});
