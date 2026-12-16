// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { SignatureScheme } from '@mysten/sui/cryptography';
import { type ReactNode } from 'react';

import { CopyButton } from '@/components/ui/CopyButton';
import { content } from '@/content';
import { formatLongAddress } from '@/lib/sui-utils';

const FIELDS = content.common.fields;
const TOASTS = content.toasts;

/**
 * A signer's key as label and value rows: its type, the whole address and
 * the public key, shortened since an ML-DSA-65 key runs to thousands of
 * characters. Address and key copy whole.
 */
export function SignerKeyDetails({
	address,
	publicKey,
	scheme,
}: {
	address: string;
	publicKey: string;
	scheme: SignatureScheme | undefined;
}) {
	return (
		<dl className="flex flex-col divide-y">
			{scheme && (
				<Row label={FIELDS.keyType}>
					<span data-testid="signer-key-type">
						{content.common.keyType(scheme)}
					</span>
				</Row>
			)}
			<Row
				label={FIELDS.address}
				copy={
					<CopyButton
						value={address}
						size="inline"
						successMessage={TOASTS.addressCopied}
						className="hover:text-foreground"
						data-testid="signer-key-address-copy"
					/>
				}
			>
				<span
					className="font-mono break-all"
					data-testid="signer-key-address"
				>
					{address}
				</span>
			</Row>
			<Row
				label={FIELDS.publicKey}
				copy={
					<CopyButton
						value={publicKey}
						size="inline"
						successMessage={TOASTS.publicKeyCopied}
						className="hover:text-foreground"
						data-testid="signer-public-key-copy"
					/>
				}
			>
				<span className="font-mono">
					{formatLongAddress(publicKey)}
				</span>
			</Row>
		</dl>
	);
}

/** A label over its value, with the copy button at the card's right edge. */
function Row({
	label,
	copy,
	children,
}: {
	label: string;
	copy?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-0.5 py-2.5 first:pt-0 last:pb-0">
			<dt className="text-12 text-muted-foreground">
				{label}
			</dt>
			<dd className="flex min-w-0 items-start justify-between gap-4 text-13">
				<span className="min-w-0">{children}</span>
				{copy && <span className="mt-px flex">{copy}</span>}
			</dd>
		</div>
	);
}
