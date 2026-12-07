// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Info } from 'lucide-react';
import { useState } from 'react';

import { Chip, chipVariants } from '@/components/ui/chip';
import { LearnMoreLink } from '@/components/ui/learn-more-link';
import {
	Popover,
	PopoverArrow,
	PopoverContent,
	PopoverTrigger,
} from '@/components/ui/popover';
import {
	tooltipArrowClass,
	tooltipPopupClass,
} from '@/components/ui/tooltip';
import { content } from '@/content';
import { type SignerEntry } from '@/lib/signers';
import { cn } from '@/lib/utils';

const COPY = content.signers.status;
const INVITATION_DOCS =
	'/guide/create-a-pod#accept-an-invitation';

const STATUS_CHIP = {
	accepted: {
		variant: 'success',
		label: COPY.accepted,
	},
	rejected: {
		variant: 'error',
		label: COPY.rejected,
	},
	pending: {
		variant: 'warning',
		label: COPY.pending,
	},
} as const;

/**
 * Where a signer's invitation stands, as a status chip. With `explain`,
 * the Invited chip says what the status means on hover, focus or tap.
 */
export function SignerStatusChip({
	status,
	explain = false,
}: {
	status: SignerEntry['status'];
	explain?: boolean;
}) {
	if (explain && status === 'pending')
		return <InvitedChip />;
	const { variant, label } = STATUS_CHIP[status];
	return <Chip variant={variant}>{label}</Chip>;
}

function InvitedChip() {
	const [open, setOpen] = useState(false);
	const { variant, label } = STATUS_CHIP.pending;
	// A popover, not a tooltip, so a tap opens it too.
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger
				openOnHover
				delay={150}
				aria-label={COPY.pendingHelpLabel}
				data-testid="member-status-help"
				// Keyboard focus opens it; a mouse press focuses without :focus-visible.
				onFocus={(event) => {
					if (event.currentTarget.matches(':focus-visible'))
						setOpen(true);
				}}
				className={cn(
					chipVariants({ variant }),
					'cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring',
				)}
			>
				{label}
				<Info className="size-3" />
			</PopoverTrigger>
			<PopoverContent
				side="top"
				initialFocus={false}
				finalFocus={false}
				className={cn(
					tooltipPopupClass,
					'border bg-popover text-popover-foreground ring-0 duration-150',
				)}
			>
				<p className="text-12 leading-relaxed">
					{COPY.pendingHelp}{' '}
					<LearnMoreLink path={INVITATION_DOCS} />
				</p>
				<PopoverArrow className={tooltipArrowClass} />
			</PopoverContent>
		</Popover>
	);
}
