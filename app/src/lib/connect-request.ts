// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// The request the connect window was opened with, read once from the hash
// `connect-hash.ts` took out of the URL.
import { WalletPostMessageChannel } from '@mysten/window-wallet-core';

import {
	readRequest,
	type ConnectRequest,
} from './connect';
import {
	connectHash,
	forgetConnectHash,
} from './connect-hash';

export type OpenedRequest =
	| {
			channel: WalletPostMessageChannel;
			request: Exclude<ConnectRequest, { kind: 'invalid' }>;
	  }
	/** `none`: no request. `noOpener`: no app's window to answer. `unreadable`: not a request. */
	| { problem: 'none' | 'noOpener' | 'unreadable' };

function open(): OpenedRequest {
	if (!connectHash) return { problem: 'none' };
	const opened = read(connectHash);
	// Nothing to answer, now or after a reload.
	if ('problem' in opened) forgetConnectHash();
	return opened;
}

function read(hash: string): OpenedRequest {
	// A restored tab, or a link someone followed: no app waits for it.
	if (!window.opener) return { problem: 'noOpener' };
	try {
		const channel =
			WalletPostMessageChannel.fromUrlHash(hash);
		const request = readRequest(channel.getRequestData());
		return request.kind === 'invalid'
			? { problem: 'unreadable' }
			: { channel, request };
	} catch {
		return { problem: 'unreadable' };
	}
}

export const openedRequest: OpenedRequest = open();

type Answer = Parameters<
	WalletPostMessageChannel['sendMessage']
>[0];

let answered = false;

/** Whether the app already has its answer: the request is over. */
export const isAnswered = () => answered;

/**
 * Sends the app its answer, once: the channel takes one message, and a
 * reload must not answer again. False when the app already has one, or
 * its tab is gone.
 */
export function answerApp(
	channel: WalletPostMessageChannel,
	answer: Answer,
): boolean {
	if (answered) return false;
	answered = true;
	forgetConnectHash();
	try {
		channel.sendMessage(answer);
		return true;
	} catch {
		// The app's tab was closed since: nobody is left to tell.
		return false;
	}
}
