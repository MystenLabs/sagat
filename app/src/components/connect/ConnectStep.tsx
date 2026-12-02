// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { formatAddress } from '@mysten/sui/utils';
import { type WalletPostMessageChannel } from '@mysten/window-wallet-core';
import { useMutation } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { useState } from 'react';

import {
	Button,
	disabledButton,
} from '@/components/ui/button';
import { cardClass } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { SkeletonRows } from '@/components/ui/skeleton';
import {
	Notice,
	RetryNotice,
} from '@/components/wizard/parts';
import { content } from '@/content';
import { useNetwork } from '@/contexts/NetworkContext';
import { useUserMultisigs } from '@/hooks/useUserMultisigs';
import { accountName } from '@/lib/account-name';
import { apiV1Client } from '@/lib/api';
import { shownApiError } from '@/lib/api-errors';
import { type ConnectRequest } from '@/lib/connect';
import { answerApp } from '@/lib/connect-request';
import { networkLabel } from '@/lib/network';
import { MutationKeys } from '@/lib/queryKeys';
import { sameAddress } from '@/lib/sui-utils';
import { cn } from '@/lib/utils';

import { type Decline } from './ConnectRequestPage';
import { RequestHeading } from './parts';

const COPY = content.connect.connect;

/** An app asks to use a pod as its wallet: what that means, and which pod. */
export function ConnectStep({
	request,
	channel,
	onDecline,
	onDone,
}: {
	request: Extract<ConnectRequest, { kind: 'connect' }>;
	channel: WalletPostMessageChannel;
	onDecline: Decline;
	/** The app has its session and the window is still open. */
	onDone: () => void;
}) {
	const { network } = useNetwork();
	const pods = useUserMultisigs();
	const rows = pods.data ?? [];
	// A pod whose signers failed a check is listed, and can't be picked.
	const pickable = rows.filter((pod) => !pod.refused);
	const [picked, setPicked] = useState<string | null>(null);
	// With one pod to pick, it is picked.
	const selected =
		pickable.find((pod) => pod.address === picked) ??
		(pickable.length === 1 ? pickable[0] : undefined);

	const connect = useMutation({
		mutationKey: [MutationKeys.CreateAppSession],
		mutationFn: async (address: string) => {
			const created = await apiV1Client.createAppSession(
				address,
				{ origin: request.origin, network },
			);
			// The app gets only a session for what was reviewed here.
			if (
				created.origin !== request.origin ||
				created.accounts.length !== 1 ||
				!sameAddress(created.accounts[0].address, address)
			)
				throw new Error(COPY.failed);
			return created.session;
		},
		onSuccess: (session) => {
			answerApp(channel, {
				type: 'resolve',
				data: { type: 'connect', session },
			});
			window.close();
			onDone();
		},
	});

	return (
		<div className="page-shell mx-auto max-w-140 flex-1 justify-center">
			<section
				className={cn(cardClass, 'gap-5')}
				data-testid="connect-step"
			>
				<RequestHeading
					title={COPY.title}
					origin={request.origin}
					appName={request.appName}
				/>

				<ul className="flex flex-col gap-2 text-13">
					{COPY.terms.map((term) => (
						<li
							key={term}
							className="flex items-start gap-2"
						>
							<Check className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
							<span>{term}</span>
						</li>
					))}
				</ul>

				<div className="flex flex-col gap-2">
					<h2
						id="connect-pods-label"
						className="text-11 text-muted-foreground uppercase"
					>
						{COPY.choosePod}
					</h2>
					{pods.isLoading ? (
						<SkeletonRows
							rows={2}
							header={false}
							testId="connect-pods-loading"
						/>
					) : pods.isError ? (
						<RetryNotice
							onRetry={() => void pods.refetch()}
							retrying={pods.isFetching}
							testId="connect-pods-failed"
							retryTestId="connect-pods-retry"
						>
							{COPY.podsFailed}
						</RetryNotice>
					) : rows.length === 0 ? (
						<p
							className="text-13 text-muted-foreground"
							data-testid="connect-no-pods"
						>
							{COPY.noPods(networkLabel(network))}
						</p>
					) : (
						<RadioGroup
							value={selected?.address ?? ''}
							onValueChange={(value) =>
								setPicked(value as string)
							}
							disabled={connect.isPending}
							aria-labelledby="connect-pods-label"
							className="flex flex-col gap-2"
						>
							{rows.map((pod) => (
								<Radio.Root
									key={pod.address}
									value={pod.address}
									disabled={!!pod.refused}
									className="flex cursor-pointer items-center gap-3 rounded-xl border border-foreground/15 px-4 py-3 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring data-checked:border-foreground data-checked:ring-1 data-checked:ring-foreground data-disabled:cursor-default data-disabled:opacity-60 data-disabled:hover:bg-transparent"
									data-testid="connect-pod"
									data-address={pod.address}
								>
									<span className="flex min-w-0 flex-1 flex-col gap-0.5">
										<span className="truncate text-14 font-medium">
											{accountName(pod)}
										</span>
										{pod.refused ? (
											<span className="text-12 text-error-foreground">
												{COPY.podRefused}
											</span>
										) : (
											// An unnamed pod's name is its address already.
											pod.name && (
												<span className="font-mono text-12 text-muted-foreground">
													{formatAddress(pod.address)}
												</span>
											)
										)}
									</span>
									<span
										aria-hidden
										className="flex size-4 shrink-0 items-center justify-center rounded-full border border-foreground/15 transition-colors in-data-checked:border-foreground"
									>
										<Radio.Indicator className="size-2 rounded-full bg-foreground" />
									</span>
								</Radio.Root>
							))}
						</RadioGroup>
					)}
				</div>

				{connect.isError && (
					<Notice tone="error" testId="connect-failed">
						{shownApiError(connect.error, COPY.failed)}
					</Notice>
				)}

				<Separator />

				<div className="flex flex-wrap items-center justify-end gap-3">
					<Button
						type="button"
						variant="ghost"
						onClick={() => onDecline()}
						disabled={connect.isPending}
						data-testid="connect-cancel"
					>
						{content.common.actions.cancel}
					</Button>
					<Button
						type="button"
						onClick={() =>
							selected && connect.mutate(selected.address)
						}
						disabled={!selected || connect.isPending}
						className={cn(
							disabledButton,
							'max-sm:order-first max-sm:w-full',
						)}
						data-testid="connect-submit"
					>
						{connect.isPending
							? COPY.submitting
							: COPY.submit}
					</Button>
				</div>
			</section>
		</div>
	);
}
