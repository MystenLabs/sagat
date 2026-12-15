// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useCurrentAccount } from '@mysten/dapp-kit-react';
import { Check, Copy } from 'lucide-react';
import { type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { cardClass } from '@/components/ui/card';
import { CopyButton } from '@/components/ui/CopyButton';
import { PageHeader } from '@/components/ui/page-header';
import { KeyText, Notice } from '@/components/wizard/parts';
import { content } from '@/content';
import { useApiAuth } from '@/contexts/ApiAuthContext';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import {
	accountPublicKey,
	unsupportedAccountScheme,
} from '@/lib/wallet';

const COPY = content.me;
const FIELDS = content.common.fields;
const TOASTS = content.toasts;
const SIGN_IN = content.signedOut.signIn;
const SIGN_IN_CARD =
	'flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-5 py-4 md:px-6';

/**
 * The connected wallet's address, key type and public key, for someone
 * adding it as a signer. Needs the wallet only; signing in is offered so
 * the key can be found from the address.
 */
export function MePage() {
	const account = useCurrentAccount();
	const {
		isCurrentAddressAuthenticated,
		isCheckingAuth,
		isAuthCheckFailing,
		isConnecting,
		signAndConnect,
	} = useApiAuth();
	const { copied, copy } = useCopyToClipboard(
		TOASTS.publicKeyCopied,
	);
	// The router shows the connect prompt without an account.
	if (!account) return null;

	const key = accountPublicKey(account);
	const unsupported = unsupportedAccountScheme(account);
	const supported = !!key && !unsupported;
	// An unreadable key still signs in; the API reads it from the signature.
	const offerSignIn = !unsupported && !isCheckingAuth;

	return (
		<div
			className="page-shell flex-1"
			data-testid="me-page"
		>
			<PageHeader
				title={COPY.title}
				description={COPY.description}
			/>
			<div className="flex flex-col gap-5">
				<section className={cardClass}>
					<dl className="flex flex-col divide-y">
						<Row label={FIELDS.address}>
							<Value
								value={account.address}
								successMessage={TOASTS.addressCopied}
								testId="me-address"
							/>
						</Row>
						{key && (
							<>
								<Row label={COPY.keyType}>
									<span
										className="text-14"
										data-testid="me-key-type"
									>
										{COPY.schemeName(key.scheme)}
									</span>
								</Row>
								<Row label={FIELDS.publicKey}>
									<KeyText
										value={key.publicKey}
										testId="me-public-key-copy-text"
									>
										<Value
											value={key.publicKey}
											successMessage={
												TOASTS.publicKeyCopied
											}
											testId="me-public-key"
										/>
									</KeyText>
								</Row>
							</>
						)}
					</dl>
					{!key ? (
						<Notice
							tone="warning"
							testId="me-key-unreadable"
						>
							{COPY.keyUnreadable}
						</Notice>
					) : supported ? (
						<Button
							className="w-fit"
							onClick={() => void copy(key.publicKey)}
							data-testid="me-copy-public-key"
						>
							{copied ? <Check /> : <Copy />}
							{content.common.actions.copyPublicKey}
						</Button>
					) : (
						<Notice tone="warning" testId="me-unsupported">
							{content.errors.unsupportedKeyAsMember(
								key.scheme,
							)}
						</Notice>
					)}
				</section>

				{offerSignIn && isCurrentAddressAuthenticated && (
					<section
						className={SIGN_IN_CARD}
						data-testid="me-signed-in"
					>
						<p className="text-13 text-foreground-secondary">
							{COPY.signedIn}
						</p>
					</section>
				)}

				{offerSignIn && !isCurrentAddressAuthenticated && (
					<section
						className={SIGN_IN_CARD}
						data-testid="me-sign-in"
					>
						<p className="text-13 text-foreground-secondary">
							{COPY.signIn}
						</p>
						<Button
							variant="outline"
							onClick={() =>
								signAndConnect({ notice: 'toast' })
							}
							disabled={isConnecting || isAuthCheckFailing}
							data-testid="me-sign-in-button"
						>
							{isConnecting
								? SIGN_IN.signingIn
								: SIGN_IN.button}
						</Button>
					</section>
				)}
			</div>
		</div>
	);
}

function Row({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0">
			<dt className="text-12 text-muted-foreground">
				{label}
			</dt>
			<dd className="min-w-0">{children}</dd>
		</div>
	);
}

/** A full value in mono, with a copy button. */
function Value({
	value,
	successMessage,
	testId,
}: {
	value: string;
	successMessage: string;
	testId: string;
}) {
	return (
		<span className="flex min-w-0 items-center gap-2">
			<span
				className="min-w-0 font-mono text-14 break-all"
				data-testid={testId}
			>
				{value}
			</span>
			<CopyButton
				value={value}
				size="inline"
				successMessage={successMessage}
				className="hover:text-foreground"
				data-testid={`${testId}-copy`}
			/>
		</span>
	);
}
