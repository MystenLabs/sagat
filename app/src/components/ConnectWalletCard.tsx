// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	useCurrentAccount,
	useCurrentWallet,
	useWallets,
} from '@mysten/dapp-kit-react';
import type { SignatureScheme } from '@mysten/sui/cryptography';
import { TriangleAlert, Wallet } from 'lucide-react';
import { useEffect } from 'react';

import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { WalletPicker } from '@/components/WalletPicker';
import { content } from '@/content';
import { useApiAuth } from '@/contexts/ApiAuthContext';
import { unsupportedAccountScheme } from '@/lib/wallet';

const COPY = content.signedOut;

/**
 * The signed-out page: connect a wallet, then, with one connected, sign
 * the message that proves the address. Connecting only connects, so Sign
 * in is always its own click, and the retry after a declined signature.
 */
export function ConnectWalletCard({
	description = COPY.connect.description,
}: {
	/** The connect prompt's line, for a page that says why it needs a wallet. */
	description?: string;
}) {
	const currentAccount = useCurrentAccount();
	const unsupported =
		currentAccount &&
		unsupportedAccountScheme(currentAccount);
	const wallets = useWallets();
	const {
		declined,
		clearDeclined,
		connectWallet,
		signAndConnect,
		isConnecting,
		isAuthCheckFailing,
	} = useApiAuth();
	// The declined line belongs to the card that showed it. A decline
	// that lands while no card is shown is dropped too.
	useEffect(() => {
		clearDeclined();
		return () => clearDeclined();
	}, [clearDeclined]);
	// Gone when the wallet was uninstalled since: then only the picker.
	const declinedWallet =
		declined &&
		wallets.find((w) => w.name === declined.wallet);

	const note = declined && (
		<p
			role="alert"
			className="flex items-center justify-center gap-1.5 text-13 text-error-foreground"
			data-testid="connect-declined"
			data-wallet={declined.wallet}
		>
			<TriangleAlert className="size-3.5 shrink-0" />
			{declined.line}
		</p>
	);

	return (
		<div className="page-shell flex-1 justify-center">
			{unsupported ? (
				<UnsupportedAccountPrompt scheme={unsupported} />
			) : currentAccount ? (
				<EmptyState
					testId="auth-prompt"
					icon={Wallet}
					title={COPY.signIn.title}
					description={COPY.signIn.description}
					note={note}
					action={
						<Button
							onClick={() => signAndConnect()}
							disabled={isConnecting || isAuthCheckFailing}
							data-testid="sign-in-button"
						>
							{isConnecting
								? COPY.signIn.signingIn
								: COPY.signIn.button}
						</Button>
					}
				/>
			) : (
				<EmptyState
					testId="connect-wallet-prompt"
					icon={Wallet}
					title={COPY.connect.title}
					description={description}
					note={note}
					action={
						declinedWallet ? (
							<>
								<Button
									onClick={() =>
										void connectWallet(declinedWallet)
									}
									data-testid="connect-retry"
								>
									{content.common.actions.tryAgain}
								</Button>
								<WalletPicker variant="outline" />
							</>
						) : (
							<WalletPicker />
						)
					}
				/>
			)}
		</div>
	);
}

/**
 * An account of an unsupported key type can't sign in, so no Sign in: point
 * to another account in the wallet, or, with none, offer the way out.
 */
function UnsupportedAccountPrompt({
	scheme,
}: {
	scheme: SignatureScheme;
}) {
	const accounts = useCurrentWallet()?.accounts ?? [];
	const { disconnectWallet } = useApiAuth();

	return accounts.some(
		(account) => !unsupportedAccountScheme(account),
	) ? (
		<EmptyState
			testId="unsupported-account-switch"
			icon={Wallet}
			title={COPY.unsupportedAccount.title(scheme)}
			description={COPY.unsupportedAccount.switchAccount}
		/>
	) : (
		<EmptyState
			testId="unsupported-account-no-other"
			icon={Wallet}
			title={COPY.unsupportedAccount.title(scheme)}
			description={COPY.unsupportedAccount.noOtherAccount}
			action={
				<Button
					onClick={() => void disconnectWallet()}
					data-testid="unsupported-account-disconnect"
				>
					{COPY.walletMenu.disconnect}
				</Button>
			}
		/>
	);
}
