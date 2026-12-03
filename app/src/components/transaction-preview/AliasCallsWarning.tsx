// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo } from 'react';

import { Alert } from '@/components/ui/Alert';
import { CopyButton } from '@/components/ui/CopyButton';
import { content } from '@/content';
import {
	networkLabel,
	type SuiNetwork,
} from '@/lib/network';
import {
	aliasCallsIn,
	enablesSignerChanges,
} from '@/lib/proposalUtils';

/** What the warning names as changing hands: the pod, or any sender. */
const COPY = {
	pod: content.transactionPreview.aliasCalls,
	sender: content.tools.sign.aliasCalls,
};

const LIST = content.transactionPreview.aliasCalls.list;

/** What each call does to the alias set, with the whole addresses: a cut one can be imitated. */
function AliasCallList({
	calls,
}: {
	calls: ReturnType<typeof aliasCallsIn>;
}) {
	return (
		<ul className="mt-2 flex flex-col gap-2">
			{calls.map((call, index) =>
				// Creates the set, and names no address.
				call.function === 'enable' ? null : (
					<li
						key={index}
						className="flex flex-col gap-1"
						data-testid="alias-call"
						data-function={call.function}
					>
						<div className="font-medium">
							{LIST.label(call.function)}
						</div>
						{call.aliases === null ? (
							<div data-testid="alias-call-unreadable">
								{LIST.unreadable}
							</div>
						) : (
							call.aliases.map((address, position) => (
								<div
									key={position}
									className="flex min-w-0 items-center gap-1"
								>
									<span
										className="min-w-0 font-mono text-12 break-all"
										data-testid="alias-call-address"
									>
										{address}
									</span>
									<CopyButton
										value={address}
										size="inline"
										className="text-current"
										successMessage={
											content.toasts.addressCopied
										}
									/>
								</div>
							))
						)}
					</li>
				),
			)}
		</ul>
	);
}

export function AliasCallsWarning({
	bytes,
	network,
	subject = 'pod',
	className,
}: {
	bytes: string;
	network: SuiNetwork;
	subject?: keyof typeof COPY;
	className?: string;
}) {
	const calls = useMemo(() => aliasCallsIn(bytes), [bytes]);
	if (calls.length === 0) return null;
	if (enablesSignerChanges(bytes))
		return (
			<Alert
				variant="info"
				className={className}
				data-testid="alias-calls-warning"
			>
				{COPY[subject].enablesChanges(
					networkLabel(network),
				)}
			</Alert>
		);
	const replaceAll = calls.some(
		(call) => call.function === 'replace_all',
	);
	return (
		<Alert
			variant="error"
			className={className}
			data-testid="alias-calls-warning"
			data-replace-all={replaceAll}
		>
			<div data-testid="alias-calls-message">
				{COPY[subject].warning(
					networkLabel(network),
					replaceAll,
				)}
			</div>
			<AliasCallList calls={calls} />
		</Alert>
	);
}
