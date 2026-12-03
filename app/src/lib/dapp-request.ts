// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { WalletPostMessageChannel } from '@mysten/window-wallet-core';

/** Where an app's wallet adapter opens Pods, with its request in the hash. */
export const DAPP_REQUEST_PATH = '/dapp-request';

type Channel = InstanceType<
	typeof WalletPostMessageChannel
>;
export type DappRequest = ReturnType<
	Channel['getRequestData']
>;
type ResponsePayload = Parameters<
	Channel['sendMessage']
>[0];

/** What Pods answers a sign-and-execute request with once it is a proposal. */
export interface ProposedAnswer {
	type: 'sign-and-execute-transaction-proposed';
	/** The transaction's digest, which also names the proposal in Pods. */
	digest: string;
	/** Where the app reads whether the proposal's transaction ran. */
	statusUrl: string;
}

export type ParsedDappRequest =
	| {
			kind: 'ok';
			request: DappRequest;
			origin: string;
			reply: DappReply;
	  }
	| { kind: 'invalid' }
	| { kind: 'no-opener' };

/**
 * Answers the app, once: `sendProposed` keeps the window open, `close`
 * answers and closes it. Posted to the app's origin only, so a page that
 * lied about its URL never hears back.
 */
export interface DappReply {
	/** The proposal exists; the app now follows it on its own. */
	sendProposed: (answer: ProposedAnswer) => void;
	/** Answers, unless the app already has its answer, then closes the window. */
	close: (payload?: ResponsePayload) => void;
	reject: (reason: string) => void;
}

/** Reads the request in this window's hash, as an app's adapter wrote it. */
export function parseDappRequest(
	hash = window.location.hash.slice(1),
): ParsedDappRequest {
	if (typeof window === 'undefined' || !window.opener)
		return { kind: 'no-opener' };
	let channel: Channel;
	try {
		channel = WalletPostMessageChannel.fromUrlHash(hash);
	} catch {
		return { kind: 'invalid' };
	}
	const request = channel.getRequestData();
	let origin: string;
	try {
		origin = new URL(request.appUrl).origin;
	} catch {
		return { kind: 'invalid' };
	}

	let answered = false;
	const once = (answer: () => void) => {
		if (answered) return;
		answered = true;
		answer();
	};
	const close = (payload?: ResponsePayload) => {
		if (payload && !answered) {
			answered = true;
			channel.close(payload);
			return;
		}
		window.close();
	};
	const reply: DappReply = {
		sendProposed: (answer) =>
			once(() =>
				channel.sendMessage({
					type: 'resolve',
					// `@mysten/window-wallet-core` names this answer from the
					// release that adds it; the adapter on the app's side
					// checks it with its own schema.
					data: answer as unknown as Extract<
						ResponsePayload,
						{ type: 'resolve' }
					>['data'],
				}),
			),
		close,
		reject: (reason) => close({ type: 'reject', reason }),
	};

	return { kind: 'ok', request, origin, reply };
}

/**
 * Takes the request out of the address bar once it is read: it carries the
 * app's session token, which mustn't reach error reports or a reload.
 */
export function forgetDappRequestUrl() {
	const { pathname, search } = window.location;
	window.history.replaceState(
		window.history.state,
		'',
		pathname + search,
	);
}

/** The Sui network a request names, or null for one Pods can't act on. */
export function requestNetwork(
	chain: string,
): 'mainnet' | 'testnet' | 'localnet' | null {
	const network = chain.startsWith('sui:')
		? chain.slice(4)
		: null;
	return network === 'mainnet' ||
		network === 'testnet' ||
		network === 'localnet'
		? network
		: null;
}
