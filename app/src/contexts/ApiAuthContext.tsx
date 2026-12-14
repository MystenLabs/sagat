// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	useCurrentAccount,
	useCurrentNetwork,
	useDAppKit,
	type UiWallet,
} from '@mysten/dapp-kit-react';
import {
	defaultExpiry,
	PersonalMessages,
	SagatApiError,
	type Address,
	type AuthCheckResponse,
} from '@mysten/sagat';
import {
	useMutation,
	useQuery,
	useQueryClient,
} from '@tanstack/react-query';
import React, {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from 'react';

import { content } from '@/content';
import { reportUnexpected } from '@/lib/error-reporting';
import {
	announceSessionChange,
	onSessionChange,
} from '@/lib/session-channel';
import {
	sameAddress,
	validatePublicKey,
} from '@/lib/sui-utils';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { unsupportedAccountScheme } from '@/lib/wallet';
import {
	isWalletDecline,
	SignInCancelledError,
	WalletSignInError,
} from '@/lib/wallet-session';
import {
	isWalletConnect,
	walletConnect,
} from '@/lib/walletconnect';

import { apiClient } from '../lib/api';
import { MutationKeys, QueryKeys } from '../lib/queryKeys';

const TOASTS = content.toasts;
const COPY = content.signedOut;

function walletFailureLine(wallet: string, error: unknown) {
	return isWalletDecline(error)
		? COPY.declined(wallet)
		: errorMessage(error, COPY.walletFailed(wallet));
}

interface ApiAuthContextType {
	// Auth state from API
	isAuthenticated: boolean;
	authenticatedAddresses: string[];
	isCheckingAuth: boolean;
	// The auth check failed without an answer from the API (network
	// error, timeout, 5xx, or a block in front of it), so we can't tell
	// whether the user is signed in.
	isApiUnreachable: boolean;
	// The last settled auth check failed, even if an earlier answer still
	// holds. A signature would only fail at the connect call.
	isAuthCheckFailing: boolean;
	isRetryingAuth: boolean;
	retryAuthCheck: () => void;

	// Current wallet account state
	currentAddress: Address | null;
	isCurrentAddressAuthenticated: boolean;

	// Actions
	// Asks the connected wallet for the sign-in signature.
	signAndConnect: (options?: SignInOptions) => void;
	// From a wallet pick (after WalletConnect's prompt), or a Sign in click,
	// until it settles.
	isConnecting: boolean;

	// The last connect or signature request, declined or failed.
	declined: Declined | null;
	clearDeclined: () => void;
	// Connects the wallet only; signing in is a separate click.
	connectWallet: (
		wallet: UiWallet,
		options?: ConnectOptions,
	) => Promise<void>;
	// Signs out of the API, then disconnects the wallet.
	disconnectWallet: () => Promise<void>;
}

interface SignInOptions {
	// Where a declined signature shows: only full routes have a
	// connect card, so the wallet menu asks for a toast elsewhere.
	notice?: 'card' | 'toast';
}

interface ConnectOptions {
	// Where a declined connect shows: a public page has no connect
	// card, so the sidebar's picker asks for a toast there.
	notice?: 'card' | 'toast';
}

interface Declined {
	wallet: string;
	line: string;
}

const ApiAuthContext = createContext<
	ApiAuthContextType | undefined
>(undefined);

const AUTH_QUERY_KEY = ['auth', 'check'] as const;

const SIGNED_OUT: AuthCheckResponse = {
	authenticated: false,
	addresses: [],
};

async function checkAuth(): Promise<AuthCheckResponse> {
	try {
		return await apiClient.checkAuth();
	} catch (error) {
		// No (or an expired) session is an answer, not an outage. The API
		// only answers 401 here; a 403 comes from something in front of it.
		if (
			error instanceof SagatApiError &&
			error.status === 401
		) {
			return SIGNED_OUT;
		}
		throw error;
	}
}

export function ApiAuthProvider({
	children,
}: {
	children: React.ReactNode;
}) {
	const queryClient = useQueryClient();

	// Get current account from dApp Kit
	const dappKit = useDAppKit();

	const currentAccount = useCurrentAccount();

	// `/auth/check` answers for the session (every address signed in), not
	// one account, so there's one query: an account switch reads the same
	// answer, and a failure holds until a later check succeeds.
	const {
		data: authData,
		isLoading: isCheckingAuth,
		isFetching: isFetchingAuth,
		isError: isAuthCheckFailing,
		refetch: refetchAuth,
	} = useQuery<AuthCheckResponse>({
		queryKey: AUTH_QUERY_KEY,
		queryFn: checkAuth,
		// One quick retry rides out a single 502 during a deploy. An API
		// that refuses or errors still reaches the unreachable state in
		// about a second; one that hangs takes two request timeouts.
		retry: 1,
		retryDelay: 500,
		// Offline is just another way to not reach the API: run the check
		// anyway so it fails, instead of pausing in a state that reads as
		// signed out. This mode turns off the re-check on reconnect, so
		// turn it back on.
		networkMode: 'always',
		refetchOnReconnect: true,
		// Always check when account changes
		enabled: true,
		// refetch on windows focus to make sure we sync across tabs.
		refetchOnWindowFocus: true,
	});

	const [declined, setDeclined] = useState<Declined | null>(
		null,
	);

	// Re-check auth when wallet account changes. A decline was another
	// account's, so its note goes on a switch, but stays on the connect
	// card after a declined connect, which leaves no account.
	useEffect(() => {
		refetchAuth();
		if (currentAccount) setDeclined(null);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [currentAccount?.address]);

	// A note can name the network to switch the wallet to.
	const network = useCurrentNetwork();
	useEffect(() => setDeclined(null), [network]);

	// Run here after a sign-in or sign-out, and in every other tab.
	const afterSignIn = useCallback(async () => {
		await refetchAuth();
		await queryClient.invalidateQueries({
			queryKey: [QueryKeys.Multisigs],
		});
		await queryClient.invalidateQueries({
			queryKey: [QueryKeys.Proposals],
		});
	}, [queryClient, refetchAuth]);

	const afterSignOut = useCallback(async () => {
		queryClient.clear();
		await refetchAuth();
	}, [queryClient, refetchAuth]);

	// Bumped by every logout and by a disconnect from the wallet's side,
	// so a sign-in that started before either can tell its answer came
	// too late.
	const sessionGeneration = useRef(0);

	// A disconnect from the wallet's side drops a sign-in still in
	// flight, as a logout does (a cookie its answer sets is cleared), but
	// doesn't otherwise sign out of the API. A switch between accounts
	// does not: a late answer for another account is still checked by
	// address in onError.
	useEffect(
		() =>
			dappKit.stores.$connection.listen((next, prev) => {
				if (prev?.account && !next.account)
					sessionGeneration.current++;
			}),
		[dappKit],
	);

	useEffect(
		() =>
			onSessionChange(async (change) => {
				if (change === 'signed-in') {
					void afterSignIn();
					return;
				}
				sessionGeneration.current++;
				// End where a reload would: the other tab cleared the wallet.
				setDeclined(null);
				if (dappKit.stores.$connection.get().account)
					await dappKit.disconnectWallet();
				await afterSignOut();
			}),
		[afterSignIn, afterSignOut, dappKit],
	);

	// Connect mutation - signs message and sends to API
	const connectMutation = useMutation({
		mutationKey: [MutationKeys.SignIn],
		// The variable only steers onError; the sign-in ignores it.
		mutationFn: async (_options?: SignInOptions) => {
			// The kit's store, not the render's: right after a connect or an
			// account switch the render hasn't caught up yet.
			const { account, wallet } =
				dappKit.stores.$connection.get();
			if (!account)
				throw new Error(content.errors.noWalletConnected);
			// The card and the menu don't offer it, but the account can
			// change in the wallet between the render and the click.
			const unsupported = unsupportedAccountScheme(account);
			if (unsupported)
				throw new Error(
					COPY.unsupportedAccount.title(unsupported),
				);
			// Rejecting here (not returning) lets onError toast it.
			if (
				queryClient.getQueryState(AUTH_QUERY_KEY)
					?.status === 'error'
			)
				throw new Error(content.errors.serviceUnreachable);
			const generation = sessionGeneration.current;
			const expiry = defaultExpiry();

			// Sign with current account. Any failure here is the wallet's:
			// the user declined, or the wallet refused.
			let signResult;
			try {
				signResult = await dappKit.signPersonalMessage({
					message: new TextEncoder().encode(
						PersonalMessages.connect(expiry),
					),
				});
			} catch (error) {
				// A rejection that lands after a logout must not touch
				// whatever is connected now.
				if (sessionGeneration.current !== generation)
					throw new SignInCancelledError();
				throw new WalletSignInError(
					wallet?.name ?? COPY.unnamedWallet,
					account.address,
					error,
				);
			}

			// Send to API
			const result = await apiClient.connect(
				signResult.signature,
				expiry,
			);
			if (sessionGeneration.current !== generation) {
				// The session ended meanwhile (a logout, or a disconnect in
				// the wallet), but this answer has just set a session cookie:
				// it must not outlive that. Only a failed sign-out is
				// reported: the app already shows the wallet signed out.
				try {
					await apiClient.disconnect();
					announceSessionChange('signed-out');
				} catch (error) {
					reportUnexpected(error, {
						operation: 'late-sign-out',
					});
					toast.error(TOASTS.lateSignInKeptSession);
				}
				await refetchAuth();
				throw new SignInCancelledError();
			}
			return result;
		},
		onMutate: () => setDeclined(null),
		onSuccess: async () => {
			announceSessionChange('signed-in');
			await afterSignIn();
		},
		onError: (error: Error, options?: SignInOptions) => {
			// The session ended (a logout, or a disconnect in the wallet) and
			// the app already shows signed out; a failure toast would contradict it.
			if (error instanceof SignInCancelledError) return;
			if (!(error instanceof WalletSignInError)) {
				toast.error(
					TOASTS.authenticationFailed(error.message),
				);
				return;
			}
			// A late answer to an earlier wallet or account must not touch
			// the one connected now.
			if (
				dappKit.stores.$connection.get().account
					?.address !== error.address
			)
				return;
			const line = walletFailureLine(
				error.wallet,
				error.cause,
			);
			// The wallet stays connected, so Sign in is the retry.
			if (options?.notice === 'toast') toast.error(line);
			else setDeclined({ wallet: error.wallet, line });
		},
	});

	// Disconnect mutation
	const disconnectMutation = useMutation({
		mutationKey: [MutationKeys.SignOut],
		mutationFn: () => apiClient.disconnect(),
		onSuccess: async () => {
			announceSessionChange('signed-out');
			await afterSignOut();
		},
		onError: (error: Error) => {
			toast.error(TOASTS.disconnectFailed(error.message));
		},
	});

	// One connect at a time: a second pick while the wallet's prompt is
	// open would race the first for the connection. A sign-in started
	// from the menu or the card holds it too, so a reconnect can't start
	// while a signature is out and its late answer can't undo a newer
	// session.
	const connectInFlight = useRef(false);
	// Covers connect and sign-in, not WalletConnect's prompt, so the card reads
	// "Signing in…" until the answer, not just while the signature is out.
	const [connecting, setConnecting] = useState(false);

	const withConnectLock = async (
		run: () => Promise<unknown>,
	) => {
		if (connectInFlight.current) return;
		connectInFlight.current = true;
		setConnecting(true);
		try {
			await run();
		} finally {
			connectInFlight.current = false;
			setConnecting(false);
		}
	};

	// Bumped by every pick that starts, so a WalletConnect answer that
	// lands after a newer pick is ignored.
	const latestPick = useRef(0);

	const declineConnect = (
		wallet: UiWallet,
		notice: ConnectOptions['notice'],
		error: unknown,
	) => {
		reportUnexpected(error, {
			source: 'wallet',
			operation: 'wallet-connect',
		});
		const line = walletFailureLine(wallet.name, error);
		if (notice === 'toast') toast.error(line);
		else setDeclined({ wallet: wallet.name, line });
	};

	const connectWithLock = (
		wallet: UiWallet,
		notice: ConnectOptions['notice'],
	) =>
		withConnectLock(async () => {
			latestPick.current++;
			setDeclined(null);
			try {
				await dappKit.connectWallet({ wallet });
			} catch (error) {
				declineConnect(wallet, notice, error);
			}
		});

	// WalletConnect's prompt stays pending after its modal is closed, so
	// it is answered outside the lock and only then connected through it.
	const connectWalletConnect = async (
		wallet: UiWallet,
		notice: ConnectOptions['notice'],
	) => {
		if (!walletConnect || connectInFlight.current) return;
		const pick = ++latestPick.current;
		setDeclined(null);
		const isStale = () =>
			pick !== latestPick.current ||
			!!dappKit.stores.$connection.get().account;
		try {
			await walletConnect.features[
				'standard:connect'
			].connect();
		} catch (error) {
			if (!isStale()) declineConnect(wallet, notice, error);
			return;
		}
		if (!isStale()) return connectWithLock(wallet, notice);
		// Keep the session if WalletConnect is the wallet connected now.
		const connected =
			dappKit.stores.$connection.get().wallet;
		if (!connected || !isWalletConnect(connected))
			await walletConnect.features['standard:disconnect']
				.disconnect()
				.catch(() => {});
	};

	const connectWallet = (
		wallet: UiWallet,
		{ notice = 'card' }: ConnectOptions = {},
	) =>
		isWalletConnect(wallet)
			? connectWalletConnect(wallet, notice)
			: connectWithLock(wallet, notice);

	const runSignIn = (options?: SignInOptions) =>
		withConnectLock(() =>
			// onError handles the failures.
			connectMutation.mutateAsync(options).catch(() => {}),
		);

	const disconnectWallet = async () => {
		// First, so a sign-in already in flight knows it lost.
		sessionGeneration.current++;
		setDeclined(null);
		// Sign out of the API first; the wallet disconnects even if that
		// fails (the mutation toasts the failure).
		let signedOut = true;
		try {
			await disconnectMutation.mutateAsync();
		} catch {
			signedOut = false;
		}
		// The kit swallows a wallet's refusal to disconnect and disconnects
		// locally regardless. It throws when no wallet is connected.
		if (dappKit.stores.$connection.get().wallet)
			await dappKit.disconnectWallet();
		// Only when the sign-out worked, so it never sits beside a failure.
		if (signedOut) toast.success(TOASTS.walletDisconnected);
	};

	// Stable, so effects can depend on it.
	const clearDeclined = useCallback(
		() => setDeclined(null),
		[],
	);

	// Only entries whose key makes up their address count as signed in.
	const signedInAddresses =
		authData?.addresses?.filter((x) => {
			const { address } = validatePublicKey(x.publicKey);
			return !!address && sameAddress(address, x.address);
		}) ?? [];

	const currentAddress =
		signedInAddresses.find(
			(x) => x.address === currentAccount?.address,
		) || null;

	const isCurrentAddressAuthenticated = !!currentAddress;

	// A failed refetch keeps the last answer, so a blip on refocus doesn't
	// sign anyone out. Without a session for this address, a failed check
	// means we can't tell, and asking for a signature would only fail.
	const isApiUnreachable =
		isAuthCheckFailing && !isCurrentAddressAuthenticated;

	const value: ApiAuthContextType = {
		// Auth state
		isAuthenticated: authData?.authenticated ?? false,
		authenticatedAddresses: signedInAddresses.map(
			(x) => x.address,
		),
		isCheckingAuth,
		isApiUnreachable,
		isAuthCheckFailing,
		isRetryingAuth: isFetchingAuth,
		retryAuthCheck: () => {
			void refetchAuth();
		},

		// Current wallet
		currentAddress,
		isCurrentAddressAuthenticated,

		// Actions
		// Failures go to onError, so callers needn't catch.
		signAndConnect: (options) => void runSignIn(options),
		isConnecting: connecting,

		declined,
		clearDeclined,
		connectWallet,
		disconnectWallet,
	};

	return (
		<ApiAuthContext.Provider value={value}>
			{children}
		</ApiAuthContext.Provider>
	);
}

// eslint-disable-next-line react-refresh/only-export-components
export function useApiAuth() {
	const context = useContext(ApiAuthContext);
	if (!context) {
		throw new Error(
			'useApiAuth must be used within ApiAuthProvider',
		);
	}
	return context;
}
