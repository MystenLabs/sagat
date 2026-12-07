// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Info } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';

import { content } from '@/content';
import {
	signerSummary,
	type SignerEntry,
	type SignerSetStatus,
} from '@/lib/signers';
import { cn } from '@/lib/utils';

import { cardClass, CardHeading } from '../ui/card';
import { LearnMoreLink } from '../ui/learn-more-link';
import {
	Popover,
	PopoverArrow,
	PopoverContent,
	PopoverTrigger,
} from '../ui/popover';
import {
	tableClass,
	tableHeadRowClass,
	tableRowClass,
} from '../ui/table';
import {
	tooltipArrowClass,
	tooltipPopupClass,
} from '../ui/tooltip';
import { SignerName } from './SignerName';
import { SignerStatusChip } from './SignerStatusChip';

const STATUS = content.signers.status;
const INVITATION_DOCS =
	'/guide/create-a-pod#accept-an-invitation';

/**
 * The signer set as a card: a numbered row per key with its name over its
 * address, its weight and where its invitation stands. The heading says
 * how many have accepted; `children` go under it, `folded` under the table.
 */
export function SignersCard({
	rows,
	status,
	signerSet,
	className,
	action,
	menu,
	children,
	folded,
}: {
	rows: SignerEntry[];
	status: SignerSetStatus;
	/** The set's address, for a page that shows several sets. */
	signerSet?: string;
	className?: string;
	/** At the heading's end. */
	action?: ReactNode;
	/** A row's menu, in a last column. */
	menu?: (row: SignerEntry) => ReactNode;
	children?: ReactNode;
	folded?: ReactNode;
}) {
	const summary = signerSummary(status);
	const titleId = useId();

	return (
		<section
			className={cn(cardClass, className)}
			aria-labelledby={titleId}
			data-testid="signers-card"
			data-signer-set={signerSet}
		>
			<CardHeading
				id={titleId}
				title={content.signers.title}
				count={rows.length}
			>
				<span
					className="ml-auto text-right text-13 text-muted-foreground"
					data-testid="signers-summary"
				>
					{summary}
				</span>
				{action}
			</CardHeading>
			{children}
			<SignersTable rows={rows} menu={menu} />
			{folded}
		</section>
	);
}

export function SignersTable({
	rows,
	menu,
	explainInvited = true,
}: {
	rows: SignerEntry[];
	menu?: (row: SignerEntry) => ReactNode;
	/** Off for a set that no longer acts, where the explanation would be untrue. */
	explainInvited?: boolean;
}) {
	return (
		<table className={tableClass}>
			<thead>
				<tr className={tableHeadRowClass}>
					<th className="px-3">
						{content.common.fields.signer}
					</th>
					<th className="w-12 px-3 sm:w-16">
						{content.common.fields.weight}
					</th>
					<th className="w-25 px-3 sm:w-26">
						{content.signers.columns.invitation}
					</th>
					{menu && <th className="w-11" />}
				</tr>
			</thead>
			<tbody>
				{rows.map((row, i) => (
					<tr
						key={row.member.publicKey}
						className={tableRowClass}
						data-testid="member-item"
						data-address={row.address}
						data-status={row.status}
					>
						<td className="px-3 py-2.5">
							<div className="flex min-w-0 items-center gap-2.5">
								<span
									aria-hidden
									className={cn(
										'flex size-6 shrink-0 items-center justify-center rounded-full text-11 font-medium max-sm:hidden',
										row.isYou
											? 'bg-primary text-primary-foreground'
											: 'bg-secondary text-secondary-foreground',
									)}
								>
									{i + 1}
								</span>
								<SignerName
									label={row.member.label}
									address={row.address}
									marker={row.isYou ? 'you' : null}
									markerStyle="parens"
									copy
									labelTestId="member-label"
								/>
							</div>
						</td>
						<td
							className="px-3 py-2.5 tabular-nums"
							data-testid="member-weight"
						>
							{row.member.weight}
						</td>
						<td className="px-3 py-2.5">
							<div className="flex items-center gap-1">
								<SignerStatusChip status={row.status} />
								{explainInvited &&
									row.status === 'pending' && (
										<InvitedHelp />
									)}
							</div>
						</td>
						{menu && (
							<td className="pr-1 text-right">
								{menu(row)}
							</td>
						)}
					</tr>
				))}
			</tbody>
		</table>
	);
}

/** What the Invited status means, on hover, focus or tap. */
function InvitedHelp() {
	const [open, setOpen] = useState(false);
	// A popover, not a tooltip, so a tap opens it too.
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger
				openOnHover
				delay={150}
				aria-label={STATUS.pendingHelpLabel}
				data-testid="member-status-help"
				// Keyboard focus opens it; a mouse press focuses without :focus-visible.
				onFocus={(event) => {
					if (event.currentTarget.matches(':focus-visible'))
						setOpen(true);
				}}
				className="flex shrink-0 cursor-pointer items-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
			>
				<Info className="size-4" />
			</PopoverTrigger>
			<PopoverContent
				side="top"
				initialFocus={false}
				finalFocus={false}
				className={cn(
					tooltipPopupClass,
					'border bg-card text-card-foreground ring-0 duration-150',
				)}
			>
				<p className="text-12 leading-relaxed">
					{STATUS.pendingHelp}{' '}
					<LearnMoreLink path={INVITATION_DOCS} />
				</p>
				<PopoverArrow className={tooltipArrowClass} />
			</PopoverContent>
		</Popover>
	);
}
