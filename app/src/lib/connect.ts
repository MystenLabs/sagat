// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Pods Connect, kept free of React and of the browser: what an app's
// request to the connect window asks for, and whether its app session
// covers it. The window itself is `components/connect`.
import {
	isAppOrigin,
	type AppSession,
} from '@mysten/sagat/v1';
import { Transaction } from '@mysten/sui/transactions';
import {
	isValidSuiAddress,
	normalizeSuiAddress,
} from '@mysten/sui/utils';

import { stripHiddenCharacters } from './create-multisig';
import { type SuiNetwork } from './network';

/** The longest app name the window shows. */
const MAX_APP_NAME_LENGTH = 60;

const NETWORKS: SuiNetwork[] = [
	'mainnet',
	'testnet',
	'devnet',
	'localnet',
];

/** The request as `@mysten/window-wallet-core` reads it from the window's URL. */
export interface WindowRequest {
	appUrl: string;
	appName: string;
	payload:
		| { type: 'connect' }
		| {
				type:
					| 'sign-transaction'
					| 'sign-and-execute-transaction'
					| 'sign-personal-message';
				address: string;
				chain: string;
				session: string;
				transaction?: string;
		  };
}

interface FromApp {
	/** The app's origin, as the request gives it. The window answers only to it, so an app that names another's gets no answer. */
	origin: string;
	/** What the app calls itself. Only its word. */
	appName: string;
}

export type ConnectRequest =
	| ({ kind: 'connect' } & FromApp)
	| ({
			kind: 'propose';
			/** The transaction as the app's `Transaction#toJSON` wrote it. */
			transaction: string;
			/** The pod the app is connected to. */
			address: string;
			network: SuiNetwork;
			/** The app session the app got when it connected. */
			session: string;
	  } & FromApp)
	/** Signing a message, or a transaction without proposing it. */
	| ({ kind: 'unsupported' } & FromApp)
	/** An origin no app session can name, an address or a chain that is none. */
	| { kind: 'invalid' };

/** The network of a wallet standard chain (`sui:testnet`), or null. */
export function networkOfChain(
	chain: string,
): SuiNetwork | null {
	return (
		NETWORKS.find(
			(network) => chain === `sui:${network}`,
		) ?? null
	);
}

/** What the request asks the window for. */
export function readRequest(
	request: WindowRequest,
): ConnectRequest {
	let origin: string;
	try {
		origin = new URL(request.appUrl).origin;
	} catch {
		return { kind: 'invalid' };
	}
	if (!isAppOrigin(origin)) return { kind: 'invalid' };
	const from = {
		origin,
		appName: [...stripHiddenCharacters(request.appName)]
			.slice(0, MAX_APP_NAME_LENGTH)
			.join(''),
	};

	const { payload } = request;
	if (payload.type === 'connect')
		return { kind: 'connect', ...from };
	if (payload.type !== 'sign-and-execute-transaction')
		return { kind: 'unsupported', ...from };

	const network = networkOfChain(payload.chain);
	if (
		!network ||
		!isValidSuiAddress(payload.address) ||
		!payload.transaction
	)
		return { kind: 'invalid' };
	return {
		kind: 'propose',
		...from,
		transaction: payload.transaction,
		address: normalizeSuiAddress(payload.address),
		network,
		session: payload.session,
	};
}

/**
 * Whether the app session, as the API read it, is the requesting app's
 * for the pod on the network. The API checks the same when the proposal
 * is created; this refuses before anything is built or signed.
 */
export function sessionCovers(
	session: Pick<AppSession, 'origin' | 'accounts'>,
	request: Extract<ConnectRequest, { kind: 'propose' }>,
): boolean {
	return (
		session.origin === request.origin &&
		session.accounts.some(
			(account) =>
				normalizeSuiAddress(account.address) ===
					request.address &&
				account.chains.includes(`sui:${request.network}`),
		)
	);
}

/** An origin as shown: without `https://`, which every app but a local one has. */
export function originLabel(origin: string): string {
	return origin.startsWith('https://')
		? origin.slice('https://'.length)
		: origin;
}

export type AppTransaction =
	/** Not a transaction as `Transaction#toJSON` writes it. */
	| { kind: 'unreadable' }
	/** Sent from, or its gas paid by, an address that isn't the pod. */
	| { kind: 'wrong-sender' }
	/** With the pod as its sender, ready to build against a node. */
	| { kind: 'ok'; transaction: Transaction };

/**
 * Reads the transaction an app sent. An app usually leaves the gas, and
 * may leave the sender, for the wallet to fill in: the pod is the sender,
 * and pays its own gas.
 */
export function readAppTransaction(
	json: string,
	pod: string,
): AppTransaction {
	let transaction: Transaction;
	try {
		transaction = Transaction.from(json);
	} catch {
		return { kind: 'unreadable' };
	}
	const { sender, gasData } = transaction.getData();
	const isPod = (address: string) =>
		isValidSuiAddress(address) &&
		normalizeSuiAddress(address) ===
			normalizeSuiAddress(pod);
	if (
		(sender && !isPod(sender)) ||
		(gasData.owner && !isPod(gasData.owner))
	)
		return { kind: 'wrong-sender' };
	transaction.setSenderIfNotSet(pod);
	return { kind: 'ok', transaction };
}
