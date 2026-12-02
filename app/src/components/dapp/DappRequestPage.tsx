// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	useCurrentAccount,
	useCurrentNetwork,
	useDAppKit,
} from '@mysten/dapp-kit-react';
import { Transaction } from '@mysten/sui/transactions';
import { toBase64 } from '@mysten/sui/utils';
import {
	useMutation,
	useQuery,
} from '@tanstack/react-query';
import { CircleCheck, TriangleAlert } from 'lucide-react';
import {
	useEffect,
	useRef,
	useState,
	type ReactNode,
} from 'react';

import { ApiUnreachable } from '@/components/ApiUnreachable';
import { ConnectWalletCard } from '@/components/ConnectWalletCard';
import { PodsWordmark } from '@/components/Logo';
import { ReviewStep } from '@/components/new-proposal/ReviewStep';
import { WeightBar } from '@/components/proposals/WeightBar';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/button';
import { cardClass } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState } from '@/components/ui/empty-state';
import { SkeletonPage } from '@/components/ui/skeleton';
import { content } from '@/content';
import { useApiAuth } from '@/contexts/ApiAuthContext';
import { type SuiNetwork } from '@/contexts/NetworkContext';
import { usePodAliasSet } from '@/hooks/useAliasSets';
import {
	createFailedLine,
	useCreateProposal,
} from '@/hooks/useCreateProposal';
import { useGetProposal } from '@/hooks/useGetProposal';
import { useSessionBoot } from '@/hooks/useSessionBoot';
import { useTransactionPreview } from '@/hooks/useTransactionPreview';
import { useUserMultisigs } from '@/hooks/useUserMultisigs';
import { apiClient } from '@/lib/api';
import { shownApiError } from '@/lib/api-errors';
import {
	forgetDappRequestUrl,
	parseDappRequest,
	requestNetwork,
	type DappReply,
	type DappRequest,
} from '@/lib/dapp-request';
import { type AppProposal } from '@/lib/proposal-integrity';
import {
	readySignerSet,
	toProposalCardInput,
} from '@/lib/proposalUtils';
import { formatLongAddress } from '@/lib/sui-utils';
import { type MultisigWithMembersForPublicKey } from '@/lib/types';
import { cn, errorMessage } from '@/lib/utils';
import { extractPublicKeyFromBase64 } from '@/lib/wallet';

const COPY = content.dappRequest;

/**
 * The window an app opens when it uses Pods as its wallet: connect shares
 * pods with the app, sign-and-execute turns the app's transaction into a
 * proposal. Answers go back to the app that opened the window.
 */
export function DappRequestPage() {
	// Read once: the hash is the request, and answering uses its channel.
	const [parsed] = useState(() => parseDappRequest());
	useEffect(() => {
		forgetDappRequestUrl();
	}, []);

	if (parsed.kind === 'no-opener')
		return (
			<DappFrame>
				<EmptyState
					icon={TriangleAlert}
					title={COPY.noOpener.title}
					description={COPY.noOpener.description}
				/>
			</DappFrame>
		);
	if (parsed.kind === 'invalid')
		return (
			<DappFrame>
				<EmptyState
					icon={TriangleAlert}
					title={COPY.invalid.title}
					description={COPY.invalid.description}
				/>
			</DappFrame>
		);

	const { request, origin, reply } = parsed;
	const { payload } = request;

	return (
		<DappFrame appName={request.appName} origin={origin}>
			{payload.type === 'connect' ? (
				<SignedIn>
					<ConnectApp
						appName={request.appName}
						origin={origin}
						reply={reply}
					/>
				</SignedIn>
			) : payload.type ===
			  'sign-and-execute-transaction' ? (
				<SignedIn>
					<ProposeFromApp
						request={request}
						payload={payload}
						origin={origin}
						reply={reply}
					/>
				</SignedIn>
			) : (
				<Unsupported reply={reply} />
			)}
		</DappFrame>
	);
}

function DappFrame({
	appName,
	origin,
	children,
}: {
	appName?: string;
	origin?: string;
	children: ReactNode;
}) {
	return (
		<div
			className="flex min-h-svh flex-col bg-background"
			data-testid="dapp-request"
		>
			<header className="flex items-center justify-between gap-3 border-b px-5 py-3">
				<PodsWordmark />
				{appName && origin && (
					<span
						className="truncate text-13 text-muted-foreground"
						data-testid="dapp-request-from"
					>
						{COPY.from(appName, origin)}
					</span>
				)}
			</header>
			{/* Outside the shell, like the crash screen: wallet adapters open it as a tab, so it keeps a reading width. */}
			<main className="page-shell mx-auto max-w-3xl flex-1 gap-5">
				{children}
			</main>
		</div>
	);
}

/** The window's own sign-in: a wallet, then Pods' sign-in signature. */
function SignedIn({ children }: { children: ReactNode }) {
	const currentAccount = useCurrentAccount();
	const { reconnecting, checkingAuth } = useSessionBoot();
	const {
		isApiUnreachable,
		isCurrentAddressAuthenticated,
	} = useApiAuth();

	if (reconnecting || checkingAuth)
		return <SkeletonPage rows={3} />;
	if (!currentAccount) return <ConnectWalletCard />;
	if (isApiUnreachable) return <ApiUnreachable />;
	if (!isCurrentAddressAuthenticated)
		return <ConnectWalletCard />;
	return <>{children}</>;
}

/**
 * Message signing and sign-only aren't offered: answer at once, which closes
 * the window. Pods' accounts don't list those features, so wallet adapters
 * don't ask.
 */
function Unsupported({ reply }: { reply: DappReply }) {
	useEffect(() => {
		reply.reject(COPY.unsupported);
	}, [reply]);
	return null;
}

/** A pod by its name, or its address when it has none. */
const podLabel = (pod: MultisigWithMembersForPublicKey) =>
	pod.name ?? formatLongAddress(pod.address);

const usablePods = (
	pods: MultisigWithMembersForPublicKey[] | undefined,
) =>
	(pods ?? []).filter(
		(pod) => pod.isAccepted && !pod.refused,
	);

/** Choose the pods the app can propose for, then hand it its session. */
function ConnectApp({
	appName,
	origin,
	reply,
}: {
	appName: string;
	origin: string;
	reply: DappReply;
}) {
	const { currentAddress } = useApiAuth();
	const { data, isLoading } = useUserMultisigs();
	const pods = usablePods(data);
	const [chosen, setChosen] = useState<Set<string>>(
		new Set(),
	);

	const connect = useMutation({
		mutationFn: async () => {
			if (!currentAddress)
				throw new Error(content.errors.noWalletConnected);
			return apiClient.createDappConnection({
				publicKey: currentAddress.publicKey,
				origin,
				appName,
				accounts: [...chosen],
			});
		},
		onSuccess: ({ session }) =>
			reply.close({
				type: 'resolve',
				data: { type: 'connect', session },
			}),
	});

	if (isLoading) return <SkeletonPage rows={3} />;

	const toggle = (address: string, checked: boolean) =>
		setChosen((previous) => {
			const next = new Set(previous);
			if (checked) next.add(address);
			else next.delete(address);
			return next;
		});

	return (
		<section
			className={cardClass}
			data-testid="dapp-connect"
		>
			<h1 className="text-16 font-medium">
				{COPY.connect.title(appName)}
			</h1>
			<p className="text-13 text-muted-foreground">
				{COPY.connect.description}
			</p>

			{pods.length === 0 ? (
				<Alert variant="info">
					<div className="font-medium">
						{COPY.connect.noPods}
					</div>
					<div>{COPY.connect.noPodsDescription}</div>
				</Alert>
			) : (
				<ul className="flex flex-col divide-y rounded-xl border">
					{pods.map((pod) => (
						<li key={pod.address}>
							<label
								className="flex cursor-pointer items-center gap-3 px-4 py-3"
								data-testid="dapp-connect-pod"
								data-address={pod.address}
							>
								<Checkbox
									checked={chosen.has(pod.address)}
									onCheckedChange={(checked) =>
										toggle(pod.address, checked)
									}
								/>
								<span className="flex min-w-0 flex-1 flex-col">
									<span className="truncate text-13 font-medium">
										{podLabel(pod)}
									</span>
									<span className="truncate font-mono text-12 text-muted-foreground">
										{formatLongAddress(pod.address)}
									</span>
								</span>
								<span className="text-12 text-muted-foreground">
									{COPY.connect.podLine(
										content.common.thresholdLabel(
											pod.threshold,
											pod.totalWeight,
										),
									)}
								</span>
							</label>
						</li>
					))}
				</ul>
			)}

			{connect.isError && (
				<Alert variant="error">
					{shownApiError(
						connect.error,
						COPY.connect.failed,
					)}
				</Alert>
			)}

			<div className="flex justify-end gap-2">
				<Button
					variant="outline"
					onClick={() => reply.reject(COPY.rejected)}
					disabled={connect.isPending}
					data-testid="dapp-connect-cancel"
				>
					{content.common.actions.cancel}
				</Button>
				<Button
					onClick={() => connect.mutate()}
					disabled={chosen.size === 0 || connect.isPending}
					data-testid="dapp-connect-confirm"
				>
					{connect.isPending
						? COPY.connect.connecting
						: COPY.connect.connect(chosen.size)}
				</Button>
			</div>
		</section>
	);
}

type SignAndExecutePayload = Extract<
	DappRequest['payload'],
	{ type: 'sign-and-execute-transaction' }
>;

/**
 * Turns the app's transaction into a proposal from the pod: check the
 * app's session, build the bytes with the pod as sender and gas owner,
 * review them as any new proposal, then sign and save.
 */
function ProposeFromApp({
	request,
	payload,
	origin,
	reply,
}: {
	request: DappRequest;
	payload: SignAndExecutePayload;
	origin: string;
	reply: DappReply;
}) {
	const network = requestNetwork(payload.chain);
	const [proposed, setProposed] = useState<Proposed | null>(
		null,
	);

	if (!network)
		return (
			<RequestError
				title={COPY.propose.networkTitle}
				message={COPY.propose.network(payload.chain)}
				reply={reply}
			/>
		);

	if (proposed)
		return (
			<ProposalProgress
				appName={request.appName}
				proposed={proposed}
			/>
		);

	return (
		<ProposeOnNetwork
			appName={request.appName}
			payload={payload}
			origin={origin}
			network={network}
			reply={reply}
			onProposed={setProposed}
		/>
	);
}

function ProposeOnNetwork({
	appName,
	payload,
	origin,
	network,
	reply,
	onProposed,
}: {
	appName: string;
	payload: SignAndExecutePayload;
	origin: string;
	network: 'mainnet' | 'testnet' | 'localnet';
	reply: DappReply;
	onProposed: (proposed: Proposed) => void;
}) {
	const dappKit = useDAppKit();
	const currentNetwork = useCurrentNetwork();
	const { currentAddress } = useApiAuth();
	const { data: pods, isLoading: podsLoading } =
		useUserMultisigs();
	const create = useCreateProposal();
	const { dryRun, analysis, preview } =
		useTransactionPreview();
	const [title, setTitle] = useState(
		COPY.propose.defaultTitle(new URL(origin).host),
	);

	// The window works on the app's network, without changing the one the
	// main Pods tab remembers.
	useEffect(() => {
		if (currentNetwork !== network)
			dappKit.switchNetwork(network);
	}, [dappKit, currentNetwork, network]);

	const session = useQuery({
		queryKey: [
			'dapp-session',
			payload.session,
			origin,
			payload.address,
			network,
		],
		queryFn: () =>
			apiClient.verifyDappSession({
				session: payload.session,
				origin,
				address: payload.address,
				network,
			}),
		retry: false,
		staleTime: Infinity,
	});

	const pod = usablePods(pods).find(
		(candidate) => candidate.address === payload.address,
	);
	const podName = pod ? podLabel(pod) : '';
	const rightKey =
		!!session.data &&
		currentAddress?.publicKey === session.data.publicKey;

	const built = useQuery({
		queryKey: [
			'dapp-transaction',
			payload.transaction,
			payload.address,
			network,
		],
		queryFn: async () => {
			const transaction = Transaction.from(
				payload.transaction,
			);
			transaction.setSender(payload.address);
			transaction.setGasOwner(payload.address);
			return toBase64(
				await transaction.build({
					client: dappKit.getClient(network),
				}),
			);
		},
		enabled: !!pod && rightKey,
		retry: false,
		staleTime: Infinity,
	});

	// Simulate once, when the bytes are ready.
	const previewed = useRef<string | null>(null);
	useEffect(() => {
		if (!built.data || previewed.current === built.data)
			return;
		previewed.current = built.data;
		preview(built.data);
	}, [built.data, preview]);

	const submitting = useRef(false);
	const submit = () => {
		if (
			!built.data ||
			!pod ||
			create.isPending ||
			submitting.current
		)
			return;
		submitting.current = true;
		create.mutate(
			{
				multisig: pod,
				transactionData: built.data,
				description:
					title.normalize('NFC').trim() || undefined,
				dapp: { session: payload.session, origin },
			},
			{
				onSuccess: (created) => {
					reply.sendProposed({
						type: 'sign-and-execute-transaction-proposed',
						digest: created.digest,
						statusUrl: apiClient.dappExecutionUrl(
							created.digest,
						),
					});
					onProposed({
						proposal: created,
						podName,
					});
				},
				onSettled: () => {
					submitting.current = false;
				},
			},
		);
	};

	if (session.isError)
		return (
			<RequestError
				title={COPY.propose.sessionFailed}
				message={shownApiError(
					session.error,
					COPY.propose.sessionFailed,
				)}
				reply={reply}
			/>
		);
	if (session.isLoading || podsLoading)
		return (
			<SkeletonPage
				rows={3}
				message={COPY.propose.verifying}
			/>
		);
	if (!session.data) return null;

	if (!rightKey)
		return (
			<RequestError
				title={COPY.propose.wrongKeyTitle}
				message={COPY.propose.wrongKey(
					extractPublicKeyFromBase64(
						session.data.publicKey,
					).toSuiAddress(),
				)}
				reply={reply}
			/>
		);
	if (!pod)
		return (
			<RequestError
				title={COPY.propose.podMissingTitle}
				message={COPY.propose.podMissing}
				reply={reply}
			/>
		);
	if (built.isError) {
		const message = errorMessage(
			built.error,
			content.newProposal.createFailed,
		);
		return (
			<RequestError
				title={COPY.propose.title(appName, podName)}
				message={
					// How the node's and the SDK's gas selection say it; anything else shows as is.
					/insufficient SUI|no valid gas coins/i.test(
						message,
					)
						? COPY.propose.noGas(podName)
						: COPY.propose.buildFailed(message)
				}
				reply={reply}
			/>
		);
	}
	if (!built.data)
		return (
			<SkeletonPage
				rows={3}
				message={COPY.propose.building}
			/>
		);

	return (
		<section
			className={cn(cardClass, 'p-0 md:p-0')}
			data-testid="dapp-propose"
		>
			<div className="flex flex-col gap-2 px-5 pt-5 md:px-8 md:pt-8">
				<h1 className="text-16 font-medium">
					{COPY.propose.title(appName, podName)}
				</h1>
				<p className="text-13 text-muted-foreground">
					{COPY.propose.runsLater(podName)}
				</p>
			</div>
			<ReviewStep
				bytes={built.data}
				sender={{
					address: pod.address,
					name: pod.name ?? null,
				}}
				title={title}
				onTitleChange={setTitle}
				dryRun={dryRun}
				analysis={analysis}
				creating={create.isPending}
				awaitingWallet={create.awaitingWallet}
				createError={createFailedLine(create.error)}
				onRetrySimulation={() => {
					if (!built.data) return;
					previewed.current = built.data;
					preview(built.data);
				}}
				onSubmit={submit}
				onCancel={() => reply.reject(COPY.rejected)}
			/>
		</section>
	);
}

/** Something stops the request: say why, and let the app know on close. */
function RequestError({
	title,
	message,
	reply,
}: {
	title: string;
	message: string;
	reply: DappReply;
}) {
	return (
		<EmptyState
			icon={TriangleAlert}
			title={title}
			description={message}
			testId="dapp-request-error"
			action={
				<Button
					variant="outline"
					onClick={() => reply.reject(message)}
					data-testid="dapp-request-error-close"
				>
					{content.common.actions.close}
				</Button>
			}
		/>
	);
}

/** The proposal Pods made from the app's request, and its pod's name. */
interface Proposed {
	proposal: AppProposal;
	podName: string;
}

/**
 * After proposing: where the proposal stands and what happens next. The
 * app's call stays open until the proposal executes, so the way out is back
 * to the app.
 */
function ProposalProgress({
	appName,
	proposed,
}: {
	appName: string;
	proposed: Proposed;
}) {
	const wallet = useCurrentAccount();
	const { data } = useGetProposal(proposed.proposal.digest);
	const received = data ?? proposed.proposal;
	const aliases = usePodAliasSet(received.accountAddress, {
		network: received.network as SuiNetwork,
	});
	// Counted from the checked signer sets, the viewer's first, as the proposal page counts it.
	const { status, checkedSignerSets } = toProposalCardInput(
		received,
		aliases,
		wallet?.address,
	);
	const signerSet = checkedSignerSets[0];
	const ready = readySignerSet(checkedSignerSets) !== null;
	const outcome =
		status === 'SUCCESS'
			? COPY.proposed.executed
			: status === 'FAILURE'
				? COPY.proposed.failed
				: status === 'CANCELLED'
					? COPY.proposed.cancelled
					: null;

	return (
		<section
			className={cardClass}
			data-testid="dapp-proposed"
			data-status={status}
		>
			<CircleCheck className="size-6 text-success-foreground" />
			<h1 className="text-16 font-medium">
				{COPY.proposed.title}
			</h1>
			{signerSet && (
				<>
					<p className="text-13 text-muted-foreground">
						{COPY.proposed.description(
							proposed.podName,
							signerSet.currentWeight,
							signerSet.threshold,
						)}
					</p>
					<WeightBar signerSet={signerSet} />
				</>
			)}
			{outcome && (
				<span
					className="text-13 font-medium"
					data-testid="dapp-proposed-status"
				>
					{outcome}
				</span>
			)}
			<ol className="flex flex-col divide-y rounded-xl border">
				<NextStep
					title={
						ready
							? COPY.proposed.readyTitle
							: COPY.proposed.signersTitle
					}
					line={
						ready
							? COPY.proposed.readyLine
							: COPY.proposed.signersLine(
									signerSet?.threshold ?? 0,
								)
					}
				/>
				<NextStep
					title={COPY.proposed.appWaitsTitle(appName)}
					line={COPY.proposed.appWaitsLine}
				/>
			</ol>
			<Button
				className="w-full"
				onClick={() => window.close()}
				data-testid="dapp-proposed-back"
			>
				{COPY.proposed.backToApp(appName)}
			</Button>
		</section>
	);
}

function NextStep({
	title,
	line,
}: {
	title: string;
	line: string;
}) {
	return (
		<li className="flex flex-col gap-0.5 px-4 py-3">
			<span className="text-13 font-medium">{title}</span>
			<span className="text-13 text-muted-foreground">
				{line}
			</span>
		</li>
	);
}
