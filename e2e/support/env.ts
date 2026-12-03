// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Ports and URLs for the stack the suite runs against. The defaults stay clear
// of `bun dev` (API 3000, app 5173) so both can run side by side.
const apiPort = Number(process.env.E2E_API_PORT ?? 3100);
const appPort = Number(process.env.E2E_APP_PORT ?? 4173);

export const E2E = {
	// The API only auto-allows `http://localhost:*` origins, so the app must be
	// served from `localhost` (not `127.0.0.1`).
	appUrl: `http://localhost:${appPort}`,
	appPort,
	apiUrl: `http://localhost:${apiPort}`,
	apiPort,
	rpcUrl:
		process.env.E2E_SUI_RPC_URL ?? 'http://127.0.0.1:9000',
	faucetUrl:
		process.env.E2E_SUI_FAUCET_URL ??
		'http://127.0.0.1:9123',
	databaseUrl:
		process.env.E2E_DATABASE_URL ??
		'postgresql://localhost:5432/sagat_e2e',
	// `dev` (vite dev server) is quicker to iterate on; `preview` builds and
	// serves the production app; `prebuilt` serves the one `build:app` made.
	appServer: (process.env.E2E_APP_SERVER ??
		(process.env.CI ? 'preview' : 'dev')) as
		'dev' | 'preview' | 'prebuilt',
	// An installed browser to run on (e.g. `chrome`). Unset, Playwright uses the
	// Chromium it downloaded.
	browserChannel: process.env.E2E_BROWSER_CHANNEL,
	walletName: 'E2E Wallet',
};

// Baked into a production build, so building and serving must use the same.
export const APP_ENV = {
	VITE_API_URL: E2E.apiUrl,
	VITE_LOCALNET_RPC_URL: E2E.rpcUrl,
};
