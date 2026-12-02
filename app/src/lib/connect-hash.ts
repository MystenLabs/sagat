// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Pods Connect: an app opens `/connect#<request>`, and the request can hold
// its app session. `main.tsx` imports this first, so the hash is out of the
// URL before error reporting starts reading it. No imports, so nothing
// loads ahead of it.

/** Where apps open the window: `<app origin>/connect#<request>`. */
export const CONNECT_PATH = '/connect';

const STORAGE_KEY = 'pods-connect:request';

// Out of the address bar at once. A reload reads it back from this tab's
// session storage.
function take(): string | null {
	if (window.location.pathname !== CONNECT_PATH)
		return null;
	const hash = window.location.hash.slice(1);
	try {
		if (!hash) return sessionStorage.getItem(STORAGE_KEY);
		sessionStorage.setItem(STORAGE_KEY, hash);
	} catch {
		// Without storage a reload loses the request.
	}
	if (hash) {
		try {
			window.history.replaceState(
				window.history.state,
				'',
				window.location.pathname,
			);
		} catch {
			// The hash stays in the address bar; the window still works.
		}
	}
	return hash || null;
}

/** The request the window was opened with, still encoded; null when none. */
export const connectHash: string | null = take();

/** Once the app has its answer: a reload must not answer again. */
export function forgetConnectHash() {
	try {
		sessionStorage.removeItem(STORAGE_KEY);
	} catch {
		// Nothing was stored.
	}
}
