// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { type Keypair } from '@mysten/sui/cryptography';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MLDSA65Keypair } from '@mysten/sui/keypairs/mldsa65';
import { test as base, expect } from '@playwright/test';

import { Actor } from './actor';
import { Chain } from './chain';
import { E2E } from './env';
import { Identity } from './identity';

export type Fixtures = {
	chain: Chain;
	// A user with a browser, wallet and page, for people driving the UI.
	// `otherAccounts` names further accounts in the same wallet;
	// `walletChains` narrows the chains the wallet advertises;
	// `failRestore` makes the wallet's silent session restore throw;
	// `declineSign` makes it reject every personal-message signature
	// (sign-in included) from the start (a test flips
	// `window.__e2eWallet.declineConnect` / `.declineSign` to decline
	// mid-flow);
	// `rejectSigning` makes it decline every transaction to sign;
	// `zkLogin` presents the actor's account with a zkLogin key;
	// `mldsa` gives the actor an ML-DSA-65 key instead of an Ed25519 one;
	// `hasTouch` gives the browser a touchscreen, for `.tap()`.
	createActor: (
		name: string,
		options?: {
			otherAccounts?: string[];
			walletChains?: `sui:${string}`[];
			failRestore?: boolean;
			declineSign?: boolean;
			rejectSigning?: boolean;
			zkLogin?: boolean;
			mldsa?: boolean;
			hasTouch?: boolean;
		},
	) => Promise<Actor>;
	// A user without a browser, for people who only act through the API.
	createIdentity: (
		name: string,
		options?: { mldsa?: boolean },
	) => Identity;
};

function newKeypair(mldsa?: boolean): Keypair {
	return mldsa
		? MLDSA65Keypair.generate()
		: new Ed25519Keypair();
}

export const test = base.extend<Fixtures>({
	chain: async ({}, use) => {
		await use(new Chain());
	},
	createActor: async ({ browser }, use) => {
		const actors: Actor[] = [];
		await use(async (name, options) => {
			const actor = await Actor.create(
				browser,
				name,
				newKeypair(options?.mldsa),
				(options?.otherAccounts ?? []).map(
					(other) =>
						new Identity(other, new Ed25519Keypair()),
				),
				options,
			);
			actors.push(actor);
			return actor;
		});
		// Drop routes first, so a request still in flight can't fail the test.
		await Promise.all(
			actors.flatMap((a) =>
				a.context
					.pages()
					.map((p) =>
						p.unrouteAll({ behavior: 'ignoreErrors' }),
					),
			),
		);
		await Promise.all(actors.map((a) => a.context.close()));
		// The dev server doesn't send the CSP.
		if (E2E.appServer !== 'dev')
			expect(
				actors.flatMap((a) => a.cspViolations),
				'CSP violations',
			).toEqual([]);
	},
	createIdentity: async ({}, use) => {
		await use(
			(name, options) =>
				new Identity(name, newKeypair(options?.mldsa)),
		);
	},
});

export { expect } from '@playwright/test';
