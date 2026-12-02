// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	useCurrentAccount,
	useDAppKit,
} from '@mysten/dapp-kit-react';
import { SagatApiError } from '@mysten/sagat';
import { toBase64 } from '@mysten/sui/utils';
import { type WalletPostMessageChannel } from '@mysten/window-wallet-core';
import { useQuery } from '@tanstack/react-query';
import { Pen } from 'lucide-react';
import {
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from 'react';
import { useNavigate } from 'react-router-dom';

import { SignersUnchecked } from '@/components/multisig/SignersUnchecked';
import {
	SimulationFailedNotice,
	SimulationRetry,
} from '@/components/new-proposal/ReviewStep';
import { TitleField } from '@/components/new-proposal/TitleField';
import { analyzerTab } from '@/components/preview-effects/IntentSummary';
import { ReviewExpiry } from '@/components/proposals/ProposalExpiry';
import { AliasCallsWarning } from '@/components/transaction-preview/AliasCallsWarning';
import { simulationProps } from '@/components/transaction-preview/simulation';
import { TransactionPreview } from '@/components/transaction-preview/TransactionPreview';
import { Alert } from '@/components/ui/Alert';
import {
	Button,
	disabledButton,
} from '@/components/ui/button';
import { cardClass } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { SkeletonRows } from '@/components/ui/skeleton';
import {
	FooterNote,
	Notice,
	RetryNotice,
} from '@/components/wizard/parts';
import { content } from '@/content';
import { useNetwork } from '@/contexts/NetworkContext';
import {
	createFailedLine,
	useCreateProposal,
} from '@/hooks/useCreateProposal';
import { couldNotSimulate } from '@/hooks/useDryRun';
import { useGetMultisig } from '@/hooks/useGetMultisig';
import { useNetworkOption } from '@/hooks/useNetworkOptions';
import { useTransactionPreview } from '@/hooks/useTransactionPreview';
import { useUserMultisigs } from '@/hooks/useUserMultisigs';
import { accountName } from '@/lib/account-name';
import { apiV1Client } from '@/lib/api';
import {
	originLabel,
	readAppTransaction,
	sessionCovers,
	type ConnectRequest,
} from '@/lib/connect';
import { answerApp } from '@/lib/connect-request';
import { networkLabel } from '@/lib/network';
import {
	buildFailedLine,
	checkBytes,
	titleError,
} from '@/lib/new-proposal';
import { checkPodSigners } from '@/lib/proposal-integrity';
import { proposalPagePath } from '@/lib/proposalUtils';
import { QueryKeys } from '@/lib/queryKeys';
import { signersRefusedLine } from '@/lib/signers-refused';
import { sameAddress } from '@/lib/sui-utils';
import { toast } from '@/lib/toast';
import { type MultisigWithMembersForPublicKey } from '@/lib/types';
import { withListedChecks } from '@/lib/user-multisig';
import { cn } from '@/lib/utils';
import { SignatureDeclinedError } from '@/lib/wallet-session';

import { type Decline } from './ConnectRequestPage';
import { RequestHeading } from './parts';

const CONNECT = content.connect;
const COPY = CONNECT.propose;
const NEW_PROPOSAL = content.newProposal;
const REVIEW = NEW_PROPOSAL.review;

type ProposeRequest = Extract<
	ConnectRequest,
	{ kind: 'propose' }
>;

// The API's own answer that the session is none; anything else is unknown.
const isRefusal = (error: unknown) =>
	error instanceof SagatApiError && error.status < 500;

/**
 * An app asks its pod to execute a transaction. Before anything is built:
 * the app session is the app's for this pod, the window is on the
 * request's network, and the viewer signs for the pod there.
 */
export function ProposeStep({
	request,
	channel,
	onDecline,
}: {
	request: ProposeRequest;
	channel: WalletPostMessageChannel;
	onDecline: Decline;
}) {
	const { network, setNetwork } = useNetwork();
	// Whether the window can go to the request's network at all.
	const target = useNetworkOption(request.network);
	const wallet = useCurrentAccount();
	const session = useQuery({
		queryKey: [QueryKeys.AppSession, request.session],
		queryFn: () =>
			apiV1Client.getAppSession(request.session),
		retry: (failures, error) =>
			!isRefusal(error) && failures < 2,
		staleTime: Infinity,
	});
	const onNetwork = network === request.network;
	const pods = useUserMultisigs();
	const pod = onNetwork
		? pods.data?.find(
				(row) =>
					sameAddress(row.address, request.address) &&
					row.isAccepted,
			)
		: undefined;
	const requestNetwork = networkLabel(request.network);

	const invalid =
		(session.isError && isRefusal(session.error)) ||
		(session.data && !sessionCovers(session.data, request));

	let body: ReactNode;
	if (invalid)
		body = (
			<Blocked testId="connect-session-invalid">
				{COPY.sessionInvalid}
			</Blocked>
		);
	else if (session.isError)
		body = (
			<RetryNotice
				onRetry={() => void session.refetch()}
				retrying={session.isFetching}
				testId="connect-session-unchecked"
				retryTestId="connect-session-retry"
			>
				{COPY.sessionUnchecked}
			</RetryNotice>
		);
	else if (!onNetwork)
		body = (
			<div className="flex flex-col items-start gap-3">
				<Notice
					tone="warning"
					className="w-full"
					testId="connect-wrong-network"
				>
					{COPY.wrongNetwork(requestNetwork)}
				</Notice>
				<div className="flex flex-wrap items-center gap-2">
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => setNetwork(request.network)}
						disabled={!target.enabled}
						data-testid="connect-switch-network"
					>
						{COPY.switchNetwork(requestNetwork)}
					</Button>
					{target.hint && (
						<span className="text-12 text-muted-foreground">
							{target.hint}
						</span>
					)}
				</div>
			</div>
		);
	else if (session.isPending || pods.isLoading)
		body = (
			<SkeletonRows
				rows={3}
				header={false}
				testId="connect-checking"
			/>
		);
	else if (pods.isError)
		body = (
			<RetryNotice
				onRetry={() => void pods.refetch()}
				retrying={pods.isFetching}
				testId="connect-pods-failed"
				retryTestId="connect-pods-retry"
			>
				{CONNECT.connect.podsFailed}
			</RetryNotice>
		);
	else if (!pod)
		body = (
			<Blocked testId="connect-not-your-pod">
				{COPY.notYourPod(requestNetwork)}
			</Blocked>
		);
	else
		return (
			<ProposeReview
				// Another wallet account starts over: the pod is as it sees it.
				key={`${wallet?.address}:${pod.address}`}
				request={request}
				channel={channel}
				listed={pod}
				onDecline={onDecline}
			/>
		);

	return (
		<Frame request={request}>
			{body}
			<Separator />
			<div className="flex justify-end">
				<Button
					type="button"
					variant={invalid ? 'default' : 'ghost'}
					onClick={() =>
						onDecline(
							invalid
								? CONNECT.reasons.sessionInvalid
								: undefined,
						)
					}
					data-testid="connect-reject"
				>
					{invalid
						? CONNECT.closeWindow
						: content.common.actions.reject}
				</Button>
			</div>
		</Frame>
	);
}

function Blocked({
	children,
	testId,
}: {
	children: ReactNode;
	testId: string;
}) {
	return (
		<Alert variant="error" data-testid={testId}>
			<div>{children}</div>
		</Alert>
	);
}

/** The request's card: who asks, then whatever the step shows. */
function Frame({
	request,
	podName,
	children,
}: {
	request: ProposeRequest;
	podName?: string;
	children: ReactNode;
}) {
	return (
		<div className="page-shell mx-auto max-w-240 flex-1">
			<section
				className={cn(cardClass, 'gap-5')}
				data-testid="propose-step"
			>
				<RequestHeading
					title={COPY.title}
					origin={request.origin}
					appName={request.appName}
				>
					{podName && (
						<p className="text-14 text-muted-foreground">
							{COPY.lead(podName)}
						</p>
					)}
				</RequestHeading>
				{children}
			</section>
		</div>
	);
}

/**
 * The transaction, built for the pod against the window's own node, then
 * reviewed like any new proposal: a title, the simulation, and Propose
 * and sign. The app is answered once the proposal exists.
 */
function ProposeReview({
	request,
	channel,
	listed,
	onDecline,
}: {
	request: ProposeRequest;
	channel: WalletPostMessageChannel;
	listed: MultisigWithMembersForPublicKey;
	onDecline: Decline;
}) {
	const navigate = useNavigate();
	const wallet = useCurrentAccount();
	const client = useDAppKit().getClient(request.network);
	const create = useCreateProposal();
	const { dryRun, analysis, preview } =
		useTransactionPreview();

	// The same checks the new-proposal wizard runs before its steps.
	const { data: details } = useGetMultisig(listed.address);
	const pod = withListedChecks(listed, details);
	const signers = wallet
		? checkPodSigners(pod, wallet.address)
		: null;
	const refused =
		signers && signers.kind !== 'ok'
			? signers.kind
			: listed.refused === 'notActing'
				? listed.refused
				: null;
	const unchecked =
		!refused && listed.acting?.state === 'unchecked';

	// Built once: a build picks the pod's gas coins as they are now.
	const built = useQuery({
		queryKey: [
			QueryKeys.ConnectTransaction,
			request.network,
			listed.address,
			request.transaction,
		],
		queryFn: async (): Promise<
			{ bytes: string } | { refusal: string }
		> => {
			const read = readAppTransaction(
				request.transaction,
				listed.address,
			);
			if (read.kind === 'unreadable')
				return { refusal: COPY.unreadable };
			if (read.kind === 'wrong-sender')
				return { refusal: COPY.wrongSender };
			let bytes: string;
			try {
				bytes = toBase64(
					await read.transaction.build({ client }),
				);
			} catch (error) {
				return {
					refusal: await buildFailedLine(
						client,
						listed.address,
						error,
					),
				};
			}
			// What a pasted transaction is checked for, on what was built.
			return checkBytes(bytes, listed.address).kind === 'ok'
				? { bytes }
				: { refusal: COPY.wrongSender };
		},
		enabled: !refused && !unchecked,
		retry: false,
		staleTime: Infinity,
		gcTime: Infinity,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
	const bytes =
		built.data && 'bytes' in built.data
			? built.data.bytes
			: null;
	const buildRefusal =
		built.data && 'refusal' in built.data
			? built.data.refusal
			: null;

	// Simulated once, and again when the simulation couldn't run.
	const previewed = useRef<string | null>(null);
	useEffect(() => {
		if (!bytes || previewed.current === bytes) return;
		previewed.current = bytes;
		preview(bytes);
	}, [bytes, preview]);
	const simulationUnreachable =
		dryRun.isError && couldNotSimulate(dryRun.error);
	const retrySimulation = () => {
		if (bytes) preview(bytes);
	};

	const [title, setTitle] = useState('');
	const [titleTouched, setTitleTouched] = useState(false);
	const currentTitleError = titleError(title);

	const simulation = simulationProps(dryRun);
	const settled =
		!!simulation && simulation.status !== 'pending';
	const simulationFailed =
		settled && simulation.status !== 'passed';
	const accounts = useMemo(
		() => [
			{
				address: listed.address,
				name: listed.name ?? null,
			},
		],
		[listed.address, listed.name],
	);
	const { analyzer, analyzerCount } = analyzerTab(analysis);

	const creating = create.isPending;
	const submitting = useRef(false);
	const submit = () => {
		if (!bytes || creating || submitting.current) return;
		submitting.current = true;
		create.mutate(
			{
				multisig: pod,
				transactionData: bytes,
				description:
					title.normalize('NFC').trim() || undefined,
				appSession: request.session,
			},
			{
				onSuccess: (proposal) => {
					// Answered before it executes: the app follows the proposal
					// with its app session from here.
					answerApp(channel, {
						type: 'resolve',
						data: {
							type: 'sign-and-execute-transaction',
							bytes: proposal.transactionBytes,
							digest: proposal.digest,
							signature: '',
							effects: '',
						},
					});
					// The window becomes the proposal's page: its link to
					// share, and Execute when the threshold is already met.
					navigate(
						proposalPagePath(
							listed.address,
							proposal.digest,
						),
						{ replace: true },
					);
				},
				onError: (error) => {
					if (error instanceof SignatureDeclinedError)
						toast.error(NEW_PROPOSAL.signatureDeclined);
				},
				onSettled: () => {
					submitting.current = false;
				},
			},
		);
	};
	const createError = createFailedLine(create.error);

	const submitLabel = () => {
		if (create.awaitingWallet)
			return content.common.states.confirmInWallet;
		if (creating) return REVIEW.creating;
		if (createError) return content.common.actions.tryAgain;
		return (
			<>
				<Pen />
				{simulationFailed
					? REVIEW.proposeAnyway
					: REVIEW.propose}
			</>
		);
	};

	let body: ReactNode;
	if (refused)
		body = (
			<Alert
				variant="error"
				data-testid="connect-pod-refused"
				data-rule={refused}
			>
				<div className="font-medium">
					{NEW_PROPOSAL.refusedTitle}
				</div>
				<div>
					{signersRefusedLine(refused, request.network)}
				</div>
			</Alert>
		);
	else if (unchecked)
		body = (
			<SignersUnchecked testId="connect-pod-unchecked" />
		);
	else if (buildRefusal)
		body = (
			<Notice tone="error" testId="connect-build-failed">
				{buildRefusal}
			</Notice>
		);
	else if (!bytes)
		body = (
			<div
				className="flex flex-col gap-2"
				data-testid="connect-preparing"
			>
				<p className="text-13 text-muted-foreground">
					{COPY.preparing}
				</p>
				<SkeletonRows rows={3} header={false} />
			</div>
		);
	else
		body = (
			<>
				<TitleField
					value={title}
					placeholder={NEW_PROPOSAL.titlePlaceholder}
					hint={NEW_PROPOSAL.titleHintEmpty}
					error={titleTouched ? currentTitleError : null}
					onChange={setTitle}
					onBlur={() => setTitleTouched(true)}
					disabled={creating}
				/>
				<ReviewExpiry bytes={bytes} />
				{simulationFailed && (
					<SimulationFailedNotice dryRun={dryRun} />
				)}
				<AliasCallsWarning
					bytes={bytes}
					network={request.network}
				/>
				{!simulation || simulationUnreachable ? (
					<SimulationRetry onRetry={retrySimulation} />
				) : (
					<TransactionPreview
						bytes={bytes}
						accounts={accounts}
						analyzer={analyzer}
						analyzerCount={analyzerCount}
						{...simulation}
					/>
				)}
			</>
		);

	return (
		<Frame request={request} podName={accountName(listed)}>
			{body}
			<Separator />
			{createError && (
				<Notice tone="error" testId="review-create-error">
					{createError}
				</Notice>
			)}
			<div className="flex flex-wrap items-center gap-3">
				{/* Phones, top to bottom: the note, Propose, Reject. */}
				<p className="mr-auto text-12 text-muted-foreground max-sm:order-1 max-sm:basis-full">
					<FooterNote>
						{COPY.note(originLabel(request.origin))}
					</FooterNote>
				</p>
				<Button
					type="button"
					variant="ghost"
					onClick={() => onDecline()}
					disabled={creating}
					className="max-sm:order-3"
					data-testid="connect-reject"
				>
					{content.common.actions.reject}
				</Button>
				<Button
					type="button"
					onClick={submit}
					disabled={
						!bytes ||
						!settled ||
						!!currentTitleError ||
						creating
					}
					className={cn(
						disabledButton,
						'max-sm:order-2 max-sm:w-full',
					)}
					data-testid="connect-propose"
				>
					{submitLabel()}
				</Button>
			</div>
		</Frame>
	);
}
