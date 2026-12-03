// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo } from 'react';

import { Alert } from '@/components/ui/Alert';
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
			variant="warning"
			className={className}
			data-testid="alias-calls-warning"
			data-replace-all={replaceAll}
		>
			{COPY[subject].warning(
				networkLabel(network),
				replaceAll,
			)}
		</Alert>
	);
}
