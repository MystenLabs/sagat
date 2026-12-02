// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { ChevronDown } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { CustomWalletButton } from '@/components/CustomWalletButton';
import { PodsWordmark } from '@/components/Logo';
import {
	NetworkMenuItems,
	NetworkStatusDot,
} from '@/components/NetworkMenu';
import { ThemeToggle } from '@/components/shell/ThemeToggle';
import {
	Button,
	buttonVariants,
} from '@/components/ui/button';
import { Chip } from '@/components/ui/chip';
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { content } from '@/content';
import { useNetwork } from '@/contexts/NetworkContext';
import { useSessionBoot } from '@/hooks/useSessionBoot';
import {
	answerApp,
	isAnswered,
	openedRequest,
} from '@/lib/connect-request';
import { cn } from '@/lib/utils';

const COPY = content.connect;

/**
 * The frame of the window an app opens: the wordmark, the network and the
 * wallet in a header, and the request under it. No sidebar: the window is
 * about one request. A window with nothing to answer says so here, before
 * any sign-in.
 */
export function ConnectWindow({
	children,
}: {
	children: ReactNode;
}) {
	const { holdWalletControls } = useSessionBoot();

	return (
		<div className="flex min-h-svh flex-col bg-background">
			<header
				className="flex h-12 shrink-0 items-center gap-2 border-b bg-card px-3 sm:px-4"
				data-testid="connect-window-header"
			>
				<PodsWordmark className="shrink-0" />
				{/* Phones: the wordmark, the network and the wallet fill the row. */}
				<Chip size="sm" className="max-sm:hidden">
					{COPY.windowLabel}
				</Chip>
				<div className="ml-auto flex items-center gap-1">
					<NetworkButton />
					<ThemeToggle className="text-muted-foreground hover:bg-accent hover:text-foreground data-open:bg-accent" />
					{holdWalletControls ? (
						<Skeleton className="h-7 w-36 rounded-md" />
					) : (
						<CustomWalletButton />
					)}
				</div>
			</header>
			<main className="flex min-w-0 flex-1 flex-col">
				<Unanswerable>{children}</Unanswerable>
			</main>
		</div>
	);
}

/** The network picker the sidebar has in the app. */
function NetworkButton() {
	const { network } = useNetwork();
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				aria-label={COPY.networkMenu(network)}
				className={cn(
					buttonVariants({ variant: 'ghost', size: 'sm' }),
					'gap-2 capitalize',
				)}
				data-testid="network-menu-button"
			>
				<NetworkStatusDot />
				<span className="max-sm:hidden">{network}</span>
				<ChevronDown className="size-3" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="min-w-40">
				<NetworkMenuItems />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** The request, or why the window has none it can answer. */
function Unanswerable({
	children,
}: {
	children: ReactNode;
}) {
	const [closed, setClosed] = useState(isAnswered);

	if ('problem' in openedRequest)
		return (
			<Problem
				{...COPY.problems[openedRequest.problem]}
				testId={`connect-problem-${openedRequest.problem}`}
			/>
		);
	if (openedRequest.request.kind !== 'unsupported')
		return children;

	const { channel } = openedRequest;
	return (
		<Problem
			{...COPY.problems.unsupported}
			testId="connect-problem-unsupported"
			note={closed ? COPY.done.body : undefined}
			action={
				<Button
					onClick={() => {
						answerApp(channel, {
							type: 'reject',
							reason: COPY.reasons.unsupported,
						});
						window.close();
						setClosed(true);
					}}
					data-testid="connect-close"
				>
					{COPY.closeWindow}
				</Button>
			}
		/>
	);
}

export function Problem({
	title,
	body,
	note,
	action,
	testId,
}: {
	title: string;
	body: string;
	note?: string;
	action?: ReactNode;
	testId: string;
}) {
	return (
		<div className="page-shell flex-1 justify-center">
			<EmptyState
				testId={testId}
				title={title}
				description={body}
				note={
					note && (
						<p className="text-13 text-muted-foreground">
							{note}
						</p>
					)
				}
				action={action}
			/>
		</div>
	);
}
