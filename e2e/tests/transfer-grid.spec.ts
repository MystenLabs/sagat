// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Transfers through the wizard for each way a pod can hold its funds: as
// coins, as an address balance, or both.
import {
	formatAddress,
	parseToMist,
	parseToUnits,
} from '@mysten/sui/utils';
import { type Page } from '@playwright/test';

import { content } from '../../app/src/content';
import {
	randomAddress,
	SUI_TYPE,
	type Chain,
} from '../support/chain';
import {
	expect,
	test,
	type Fixtures,
} from '../support/fixtures';
import {
	amountError,
	chooseAsset,
	chooseType,
	clickNewProposal,
	executeProposal,
	expectSimulation,
	fillRecipient,
	fillTransfer,
	openNewProposal,
	proposeAndSign,
	reviewTransfer,
	sharedAccount,
	toast,
} from '../support/new-proposal';
import {
	mintTestCoin,
	mintTestCoinToAddressBalance,
	testCoinType,
} from '../support/test-coin';

/** Amounts are as typed in the form. */
type Holding = {
	coins?: { count: number; each: string };
	addressBalance?: string;
};

const SUI_HOLDINGS: (Holding & {
	name: string;
	/** A typed amount to send; without one, only Max is tested. */
	typed?: string;
	/** What Max fills when that is less than the balance. */
	partialMax?: string;
	/** True when Max is the address balance, sent as an ordinary amount. */
	addressBalanceOnly?: boolean;
})[] = [
	{
		name: 'one coin',
		coins: { count: 1, each: '2' },
		typed: '1',
	},
	{
		name: '3 coins',
		coins: { count: 3, each: '1' },
		typed: '1.5',
	},
	{
		name: '300 coins',
		coins: { count: 300, each: '0.5' },
		typed: '75',
		partialMax: '128',
	},
	{
		name: 'address balance only',
		addressBalance: '2',
		typed: '1',
	},
	{
		name: 'one coin + address balance',
		coins: { count: 1, each: '1' },
		addressBalance: '1',
		typed: '1.2',
	},
	{
		name: 'one dust coin + address balance',
		coins: { count: 1, each: '0.000000001' },
		addressBalance: '2',
		typed: '1',
	},
	{
		name: '300 coins + address balance',
		coins: { count: 300, each: '0.5' },
		addressBalance: '10',
		typed: '5',
		addressBalanceOnly: true,
	},
	{
		name: '256 coins + address balance',
		coins: { count: 256, each: '0.5' },
		addressBalance: '10',
		addressBalanceOnly: true,
	},
	{
		name: '255 coins + address balance',
		coins: { count: 255, each: '0.5' },
		addressBalance: '10',
	},
	{
		name: 'a small address balance only',
		addressBalance: '0.005',
	},
];

// Each adds up to 10 TEST; where that is split, the typed amount needs both parts.
const TOKEN_TOTAL = '10';
const TOKEN_TYPED = '7.5';

// Gas comes from coins, the address balance or both, once each.
const TOKEN_CASES: {
	name: string;
	token: Holding;
	suiName: string;
	sui: Holding;
}[] = [
	{
		name: '2 coins',
		token: { coins: { count: 2, each: '5' } },
		suiName: 'a coin',
		sui: { coins: { count: 1, each: '1' } },
	},
	{
		name: 'address balance only',
		token: { addressBalance: '10' },
		suiName: 'address balance only',
		sui: { addressBalance: '1' },
	},
	{
		name: 'one coin + address balance',
		token: {
			coins: { count: 1, each: '5' },
			addressBalance: '5',
		},
		suiName: 'a coin + address balance',
		sui: {
			coins: { count: 1, each: '1' },
			addressBalance: '1',
		},
	},
];

test.describe('SUI transfer', () => {
	for (const {
		name,
		typed,
		partialMax,
		addressBalanceOnly,
		...sui
	} of SUI_HOLDINGS) {
		test(`${name}, Max`, async ({
			createActor,
			createIdentity,
			chain,
		}) => {
			const { page, pod } = await podHolding(
				{ createActor, createIdentity, chain },
				{ sui },
			);
			if (addressBalanceOnly)
				await sendAddressBalanceMax(
					page,
					chain,
					pod,
					sui.addressBalance!,
				);
			await sendMaxSui(page, chain, pod, {
				partialMax,
				// Without a page load, the form must not reuse the old coins.
				inApp: addressBalanceOnly,
			});
		});

		if (typed)
			test(`${name}, typed amount`, async ({
				createActor,
				createIdentity,
				chain,
			}) => {
				const { page, pod } = await podHolding(
					{ createActor, createIdentity, chain },
					{ sui },
				);
				await sendSui(page, chain, pod, typed);
			});
	}

	test('300 coins + address balance, more than the address balance is refused', async ({
		createActor,
		createIdentity,
		chain,
	}) => {
		const { page, pod } = await podHolding(
			{ createActor, createIdentity, chain },
			{
				sui: {
					coins: { count: 300, each: '0.5' },
					addressBalance: '10',
				},
			},
		);

		await fillForm(page, {
			pod,
			coinType: SUI_TYPE,
			amount: '80',
			recipient: randomAddress(),
		});
		await expect(amountError(page)).toHaveText(
			content.newProposal.overMax('10', 'SUI'),
		);
		await expect(
			page.getByTestId('transfer-review'),
		).toBeDisabled();
	});

	test('one coin, an amount that leaves too little for gas is refused', async ({
		createActor,
		createIdentity,
		chain,
	}) => {
		const { page, pod } = await podHolding(
			{ createActor, createIdentity, chain },
			{ sui: { coins: { count: 1, each: '2' } } },
		);

		await fillForm(page, {
			pod,
			coinType: SUI_TYPE,
			amount: '1.999999999',
			recipient: randomAddress(),
		});
		await page.getByTestId('transfer-review').click();
		await expect(
			page.getByTestId('transfer-error'),
		).toHaveText(content.newProposal.noGasLeftSui);
	});
});

test.describe('token transfer', () => {
	for (const { name, token, suiName, sui } of TOKEN_CASES)
		for (const amount of ['max', TOKEN_TYPED])
			test(`${name}, SUI held as ${suiName}, ${amount === 'max' ? 'Max' : 'typed amount'}`, async ({
				createActor,
				createIdentity,
				chain,
			}) => {
				const { page, pod } = await podHolding(
					{ createActor, createIdentity, chain },
					{ sui, token },
				);
				const coinType = testCoinType();
				const heldSui = await chain.balance(pod);
				const { filled, recipient, gas } = await transfer(
					page,
					chain,
					{ pod, coinType, amount },
				);

				expect(filled).toBe(
					amount === 'max' ? TOKEN_TOTAL : amount,
				);
				const sent = toTest(filled);
				await expectReceived(
					chain,
					recipient,
					sent,
					coinType,
				);
				await expectBalance(
					chain,
					pod,
					toTest(TOKEN_TOTAL) - sent,
					coinType,
				);
				await expectBalance(chain, pod, heldSui - gas);
			});
});

function toTest(amount: string) {
	return parseToUnits(amount, 6);
}

/** A 1-of-2 pod with only these funds, and Alice signed in on it. */
async function podHolding(
	fixtures: Fixtures,
	{ sui, token }: { sui: Holding; token?: Holding },
) {
	const { chain } = fixtures;
	const { alice, multisig } = await sharedAccount(
		fixtures,
		1,
		{ fund: false },
	);
	const pod = multisig.address;

	if (sui.coins)
		await chain.fundWithCoins(pod, {
			count: sui.coins.count,
			amount: parseToMist(sui.coins.each),
		});
	if (sui.addressBalance)
		await chain.fundAddressBalance(
			pod,
			parseToMist(sui.addressBalance),
		);
	await expectHolding(
		chain,
		pod,
		SUI_TYPE,
		sui,
		parseToMist,
	);

	if (token?.coins)
		await mintTestCoin(
			chain,
			pod,
			Array<bigint>(token.coins.count).fill(
				toTest(token.coins.each),
			),
		);
	if (token?.addressBalance)
		await mintTestCoinToAddressBalance(
			chain,
			pod,
			toTest(token.addressBalance),
		);
	if (token)
		await expectHolding(
			chain,
			pod,
			testCoinType(),
			token,
			toTest,
		);
	return { page: alice.page, pod };
}

/** Waits until the chain reports exactly `holding` for `address`. */
async function expectHolding(
	chain: Chain,
	address: string,
	coinType: string,
	{ coins, addressBalance }: Holding,
	toUnits: (amount: string) => bigint,
) {
	const inAddress = toUnits(addressBalance ?? '0');
	const inCoins = coins
		? BigInt(coins.count) * toUnits(coins.each)
		: 0n;
	await expect
		.poll(() => chain.addressBalance(address, coinType))
		.toBe(inAddress);
	await expectBalance(
		chain,
		address,
		inCoins + inAddress,
		coinType,
	);
}

async function expectBalance(
	chain: Chain,
	address: string,
	amount: bigint,
	coinType = SUI_TYPE,
) {
	await expect
		.poll(() => chain.balance(address, coinType))
		.toBe(amount);
}

/** Waits until `recipient` holds `amount` as an address balance, and no coins. */
async function expectReceived(
	chain: Chain,
	recipient: string,
	amount: bigint,
	coinType = SUI_TYPE,
) {
	await expect
		.poll(() => chain.addressBalance(recipient, coinType))
		.toBe(amount);
	expect(await chain.coins(recipient, coinType)).toEqual(
		[],
	);
}

/** Sends Max and checks what each side ends up with. */
async function sendMaxSui(
	page: Page,
	chain: Chain,
	pod: string,
	{
		partialMax,
		inApp,
	}: { partialMax?: string; inApp?: boolean } = {},
) {
	const held = await chain.balance(pod);
	const { filled, recipient, gas } = await transfer(
		page,
		chain,
		{ pod, coinType: SUI_TYPE, amount: 'max', inApp },
	);

	const sent = parseToMist(filled);
	expect(sent).toBe(
		partialMax ? parseToMist(partialMax) : held,
	);
	await expectReceived(chain, recipient, sent - gas);
	await expectBalance(chain, pod, held - sent);
}

/** Sends Max where it is the address balance, `amount`. */
async function sendAddressBalanceMax(
	page: Page,
	chain: Chain,
	pod: string,
	amount: string,
) {
	const recipient = randomAddress();
	await fillForm(page, {
		pod,
		coinType: SUI_TYPE,
		amount: 'max',
		recipient,
	});
	await expect(
		page.getByTestId('transfer-max-partial'),
	).toHaveText(
		content.newProposal.maxPartial(amount, 'SUI'),
	);
	await expect(
		page.getByTestId('transfer-max-gas-note'),
	).toHaveCount(0);
	await expect(
		page.getByTestId('proposal-title-input'),
	).toHaveValue(
		content.newProposal.transferTitle(
			amount,
			'SUI',
			formatAddress(recipient),
		),
	);
	await sendSui(page, chain, pod, amount, 'max');
}

/** Sends `amount`, typed or as Max, and checks what each side ends up with. */
async function sendSui(
	page: Page,
	chain: Chain,
	pod: string,
	amount: string,
	entered = amount,
) {
	const held = await chain.balance(pod);
	const { filled, recipient, gas } = await transfer(
		page,
		chain,
		{ pod, coinType: SUI_TYPE, amount: entered },
	);

	expect(filled).toBe(amount);
	const sent = parseToMist(amount);
	await expectReceived(chain, recipient, sent);
	await expectBalance(chain, pod, held - sent - gas);
}

type Form = {
	pod: string;
	coinType: string;
	/** As typed, or `max` to press Max. */
	amount: string;
	/** Opens the form by clicking through the app, with no page load. */
	inApp?: boolean;
};

/** Gives every request a latency localnet doesn't have. */
async function slowNetwork(page: Page) {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Network.enable');
	await cdp.send('Network.emulateNetworkConditions', {
		offline: false,
		latency: 300,
		downloadThroughput: -1,
		uploadThroughput: -1,
	});
}

/** Opens the form and fills it; returns the amount it then holds. */
async function fillForm(
	page: Page,
	{
		pod,
		coinType,
		amount,
		inApp,
		recipient,
	}: Form & { recipient: string },
) {
	if (inApp) {
		// The last transfer's toasts, which a page load would clear.
		await expect(toast(page, 'success')).toHaveCount(0);
		await slowNetwork(page);
		await page
			.getByTestId('multisig-tab-proposals')
			.click();
		await clickNewProposal(page);
		await chooseType(page, 'transfer');
		await chooseAsset(page, coinType);
	} else
		await openNewProposal(page, pod, {
			type: 'transfer',
			coinType,
		});
	if (amount === 'max') {
		await page.getByTestId('transfer-max-button').click();
		await fillRecipient(page, recipient);
	} else await fillTransfer(page, { amount, recipient });
	return page
		.getByTestId('transfer-amount-input')
		.inputValue();
}

/** Sends to a new recipient, from the form to execution. */
async function transfer(
	page: Page,
	chain: Chain,
	form: Form,
) {
	const recipient = randomAddress();
	const filled = await fillForm(page, {
		...form,
		recipient,
	});
	await reviewTransfer(page);
	await expectSimulation(page, 'success');
	await proposeAndSign(page);
	const digest = await executeProposal(page);
	return {
		filled,
		recipient,
		gas: await chain.gasCost(digest),
	};
}
