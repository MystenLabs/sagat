// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// An app on another origin that uses Pods Connect the way
// `@mysten/pods-wallet` does: it opens the window with a request in the
// URL's hash, takes the answer from `postMessage`, and follows a proposal
// from its own origin with its app session.
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import {
	type BrowserContext,
	type Page,
} from '@playwright/test';

import { E2E } from './env';

export const APP_NAME = 'Example Swap';

/**
 * Serves the app's page on a local port of its own, which makes it another
 * origin than the Pods app's, and one the API's own CORS list leaves out.
 * It is local because a browser keeps a page from a public address from
 * calling an API on this machine.
 */
export async function serveApp() {
	const server = createServer((_request, response) => {
		response.writeHead(200, {
			'Content-Type': 'text/html',
		});
		response.end(
			`<!doctype html><title>${APP_NAME}</title><h1>${APP_NAME}</h1>`,
		);
	});
	await new Promise<void>((resolve) =>
		server.listen(0, '127.0.0.1', resolve),
	);
	const { port } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

type Payload =
	| { type: 'connect' }
	| {
			type:
				| 'sign-and-execute-transaction'
				| 'sign-personal-message';
			transaction?: string;
			message?: string;
			address: string;
			chain: string;
			session: string;
	  };

export type Answer =
	| {
			type: 'resolve';
			data: {
				type: string;
				session?: string;
				bytes?: string;
				digest?: string;
				signature?: string;
				effects?: string;
			};
	  }
	| { type: 'reject'; reason?: string };

declare global {
	interface Window {
		__answers?: Record<string, Answer>;
	}
}

/** Opens the app's page in `context`, next to the user's Pods tabs. */
export async function openApp(
	context: BrowserContext,
	origin: string,
) {
	const page = await context.newPage();
	await page.goto(`${origin}/trade`);
	// Only what the Pods window posts back, like the wallet adapter.
	await page.evaluate((podsOrigin) => {
		window.__answers = {};
		window.addEventListener('message', (event) => {
			if (event.origin !== podsOrigin) return;
			const { id, payload } = event.data ?? {};
			if (typeof id === 'string')
				window.__answers![id] = payload;
		});
	}, E2E.appUrl);
	return page;
}

/**
 * Sends `payload` to Pods from the app: opens the window and returns it
 * with a function that waits for the app's answer.
 */
export async function requestFromApp(
	app: Page,
	payload: Payload,
) {
	const id = crypto.randomUUID();
	const [popup] = await Promise.all([
		app.context().waitForEvent('page'),
		app.evaluate(
			({ id, payload, appName, pods }) => {
				const request = {
					version: '1',
					requestId: id,
					appUrl: location.href.split('#')[0],
					appName,
					payload,
				};
				window.open(
					`${pods}/connect#${encodeURIComponent(btoa(JSON.stringify(request)))}`,
					'_blank',
				);
			},
			{ id, payload, appName: APP_NAME, pods: E2E.appUrl },
		),
	]);
	const answer = async () =>
		(
			await app.waitForFunction(
				(id) => window.__answers?.[id],
				id,
			)
		).jsonValue() as Promise<Answer>;
	return { window: popup, answer };
}

/** What the app reads of a proposal, from its own origin, with its session. */
export async function followFromApp(
	app: Page,
	digest: string,
	session: string,
) {
	return app.evaluate(
		async ({ url, session }) => {
			const response = await fetch(url, {
				headers: { Authorization: `Bearer ${session}` },
				credentials: 'omit',
			});
			return {
				status: response.status,
				body: (await response.json()) as {
					status?: string;
					execution?: {
						signature: string;
						effects: string;
					} | null;
					error?: string;
				},
			};
		},
		{
			url: `${E2E.apiUrl}/v1/connect/proposals/${digest}`,
			session,
		},
	);
}
