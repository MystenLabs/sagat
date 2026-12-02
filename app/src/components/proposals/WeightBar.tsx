// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { content } from '@/content';
import { type CountedSignerSet } from '@/lib/proposalUtils';
import { cn } from '@/lib/utils';

/**
 * A proposal's signature weight in a signer set against the set's threshold,
 * as a bar. For one proposal shown on its own; rows of proposals use
 * `ProposalWeight`'s dots, which read better small but say little for a
 * threshold of 1.
 */
export function WeightBar({
	signerSet: { currentWeight, threshold },
	className,
}: {
	signerSet: Pick<
		CountedSignerSet,
		'currentWeight' | 'threshold'
	>;
	className?: string;
}) {
	const filled = Math.min(
		currentWeight / Math.max(threshold, 1),
		1,
	);
	return (
		<div
			role="progressbar"
			aria-valuemin={0}
			aria-valuemax={threshold}
			aria-valuenow={Math.min(currentWeight, threshold)}
			aria-label={content.proposals.weight.ariaLabel(
				content.proposals.weight.label(
					currentWeight,
					threshold,
				),
			)}
			className={cn(
				'h-1.5 overflow-hidden rounded-full bg-border',
				className,
			)}
			data-testid="weight-bar"
			data-current-weight={currentWeight}
			data-total-weight={threshold}
		>
			<div
				className="h-full rounded-full bg-foreground transition-[width]"
				style={{ width: `${filled * 100}%` }}
			/>
		</div>
	);
}
