// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useCurrentAccount } from '@mysten/dapp-kit-react';
import {
	BrowserRouter,
	useLocation,
} from 'react-router-dom';

import { AppRouter } from './components/AppRouter';
import { ConnectWindow } from './components/connect/ConnectWindow';
import { PageCrashed } from './components/CrashScreen';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AppShell } from './components/shell/AppShell';
import { TestModeBanner } from './components/TestModeBanner';
import { useNetwork } from './contexts/NetworkContext';
import { CONNECT_PATH } from './lib/connect-hash';
import { reportCrash } from './lib/error-reporting';

function AppContent() {
	const location = useLocation();
	const { isTestMode, network } = useNetwork();
	const currentAccount = useCurrentAccount();

	// Hide the banner on the create flow and the public tools pages.
	const hideBanner =
		location.pathname === '/create' ||
		location.pathname.startsWith('/tools');
	const showBanner = isTestMode && !hideBanner;
	// The window an app opens: no sidebar, and the network sits in its header.
	const connect = location.pathname === CONNECT_PATH;
	const Frame = connect ? ConnectWindow : AppShell;

	return (
		<Frame>
			<ErrorBoundary
				resetKey={`${network}|${currentAccount?.address ?? ''}|${location.pathname}`}
				onError={(error, info) =>
					reportCrash(error, info, 'page')
				}
				fallback={({ reset }) => (
					<PageCrashed onRetry={reset} />
				)}
			>
				{showBanner && !connect && <TestModeBanner />}
				<AppRouter />
			</ErrorBoundary>
		</Frame>
	);
}

function App() {
	return (
		<BrowserRouter>
			<AppContent />
		</BrowserRouter>
	);
}

export default App;
