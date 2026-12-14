// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	isWalletStandardError,
	WALLET_STANDARD_ERROR__FEATURES__WALLET_ACCOUNT_CHAIN_UNSUPPORTED,
} from '@mysten/wallet-standard';

import { content } from '../content';
import { networkLabel, type SuiNetwork } from './network';

/** Thrown when the wallet's sign-in signature fails: the user declined or the wallet failed. */
export class WalletSignInError extends Error {
	readonly wallet: string;
	// The account the request was for, so a late rejection can be told apart.
	readonly address: string;
	readonly cause: Error;

	constructor(
		wallet: string,
		address: string,
		cause?: unknown,
	) {
		super(`${wallet} didn’t sign the sign-in message.`);
		this.name = 'WalletSignInError';
		this.wallet = wallet;
		this.address = address;
		// Sentry only follows causes that are Errors.
		this.cause =
			cause instanceof Error
				? cause
				: new Error(messageOf(cause));
	}
}

/** The wallet didn't sign: declined, closed or failed. Nothing was created. */
export class SignatureDeclinedError extends Error {
	/** What the wallet threw. */
	readonly cause: unknown;

	constructor(cause: unknown) {
		super('The wallet didn’t sign the proposal.');
		this.name = 'SignatureDeclinedError';
		this.cause = cause;
	}
}

/** The toast for a create the wallet didn't sign: the network to switch to, else the generic line. */
export function signatureDeclinedLine(
	error: unknown,
): string {
	return (
		wrongNetworkLine(error) ??
		content.newProposal.signatureDeclined
	);
}

/** Thrown when the session ends (a logout, or a disconnect in the wallet) while a sign-in is in flight; handled silently. */
export class SignInCancelledError extends Error {
	constructor() {
		super('Signed out while signing in');
		this.name = 'SignInCancelledError';
	}
}

const DECLINE_WORDS = /reject|declin|denied|cancel|closed/i;

function messageOf(error: unknown): string | undefined {
	if (typeof error === 'string') return error;
	if (typeof error === 'object' && error !== null) {
		const { message } = error as { message?: unknown };
		if (typeof message === 'string') return message;
	}
	return undefined;
}

// The error and the causes it wraps: wallet errors arrive wrapped.
function* causeChain(error: unknown) {
	let current = error;
	for (
		let depth = 0;
		depth < 4 && current != null;
		depth++
	) {
		yield current;
		current =
			typeof current === 'object'
				? (current as { cause?: unknown }).cause
				: undefined;
	}
}

/** Whether the user turned down a wallet prompt, read from the wallet's message or its causes. */
export function isWalletDecline(error: unknown): boolean {
	for (const current of causeChain(error)) {
		const message = messageOf(current);
		if (
			message &&
			/\buser/i.test(message) &&
			DECLINE_WORDS.test(message)
		)
			return true;
	}
	return false;
}

/** The line for a wallet account that doesn't list the app's network, or null for any other error. */
export function wrongNetworkLine(
	error: unknown,
): string | null {
	for (const current of causeChain(error)) {
		if (
			isWalletStandardError(
				current,
				WALLET_STANDARD_ERROR__FEATURES__WALLET_ACCOUNT_CHAIN_UNSUPPORTED,
			)
		) {
			// The kit asks for `sui:<network>`, the app's network.
			const network = current.context.chain.replace(
				/^sui:/,
				'',
			) as SuiNetwork;
			return content.common.walletOnAnotherNetwork(
				networkLabel(network),
			);
		}
	}
	return null;
}
