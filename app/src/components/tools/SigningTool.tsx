// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	useCurrentAccount,
	useCurrentNetwork,
	useDAppKit,
} from '@mysten/dapp-kit-react';
import {
	Transaction,
	TransactionDataBuilder,
} from '@mysten/sui/transactions';
import {
	normalizeSuiAddress,
	toBase64,
} from '@mysten/sui/utils';
import { PenLine, Send } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { analyzerTab } from '@/components/preview-effects/IntentSummary';
import { AliasCallsWarning } from '@/components/transaction-preview/AliasCallsWarning';
import {
	pendingSimulation,
	simulationProps,
	type SimulationProps,
} from '@/components/transaction-preview/simulation';
import { TransactionPreview } from '@/components/transaction-preview/TransactionPreview';
import { Alert } from '@/components/ui/Alert';
import {
	Button,
	disabledButton,
} from '@/components/ui/button';
import { CardHeading } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { SkeletonLine } from '@/components/ui/skeleton';
import { content } from '@/content';
import {
	mayTakeNodeGasPayment,
	SimulationFailedError,
} from '@/hooks/useDryRun';
import { type useTransactionAnalysis } from '@/hooks/useTransactionAnalysis';
import { useTransactionPreview } from '@/hooks/useTransactionPreview';
import { useUserMultisigs } from '@/hooks/useUserMultisigs';
import { accountName } from '@/lib/account-name';
import { reportUnexpected } from '@/lib/error-reporting';
import {
	aliasCallsIn,
	walletJsonAllowingAliasCalls,
} from '@/lib/proposalUtils';
import { thresholdLabel } from '@/lib/threshold';
import { toast } from '@/lib/toast';
import {
	errorMessage,
	getExplorerUrl,
	safeDecode,
} from '@/lib/utils';

import {
	BytesField,
	NetworkField,
	ReadOnlyField,
	ResultActions,
	ToolActions,
	ToolCard,
} from './parts';

const COPY = content.tools;
const TOASTS = content.toasts;

interface SignedResult {
	digest?: string;
	signature: string;
	bytes: string;
	/** The network it was signed on, for the explorer link. */
	network: string;
	/** Set when the transaction executed but failed on chain. */
	failure?: { message: string };
}

/** The transaction's sender, normalised, or null when it names none. */
function senderOf(transactionData: string): string | null {
	const sender =
		Transaction.from(transactionData).getData().sender;
	return sender ? normalizeSuiAddress(sender) : null;
}

/**
 * The input as base64 transaction bytes for the preview, which are also
 * the bytes signed: bytes as pasted, JSON that may take the node's gas
 * payment as the dry run built it (see `simulatedBytes`) once it
 * settled, and other JSON built offline. Null until then, or when none
 * of these work.
 */
function previewBytes(
	input: string,
	simulated?: Uint8Array,
): string | null {
	const trimmed = input.trim();
	try {
		if (!trimmed.startsWith('{')) {
			Transaction.from(trimmed);
			return trimmed;
		}
		if (mayTakeNodeGasPayment(trimmed)) {
			return simulated ? toBase64(simulated) : null;
		}
		return toBase64(
			TransactionDataBuilder.restore(
				Transaction.from(trimmed).getData(),
			).build(),
		);
	} catch {
		return null;
	}
}

const networkWarning = (
	<Alert variant="warning">
		{COPY.sign.networkWarning}
	</Alert>
);

function PreviewResult({
	simulation,
	dryRunError,
	bytes,
	analysis,
}: {
	/** The current input's simulation (see `simulationProps`). */
	simulation: SimulationProps | null;
	/** Why the current input's dry run failed, if it did. */
	dryRunError?: string;
	/** The bytes the preview shows (see `previewBytes`), also what is signed. */
	bytes: string | null;
	analysis: ReturnType<typeof useTransactionAnalysis>;
}) {
	const { analyzer, analyzerCount } = analyzerTab(analysis);

	const pending = simulation?.status === 'pending';
	const passed = simulation?.status === 'passed';
	// The block marks its own result and carries its own heading; without
	// it, this wrapper does.
	const withBlock = !!(simulation && bytes);
	const settledWithoutBlock = !pending && !withBlock;
	// One tree for pending and settled, so the preview keeps its tab when
	// the simulation lands.
	return (
		<section className="flex flex-col gap-3">
			{!withBlock && (
				<CardHeading
					title={content.common.transactionPreview}
				/>
			)}
			{/* Without the preview block, the analyzer shows on its own. */}
			{settledWithoutBlock && analyzer}
			<div
				className="flex flex-col gap-3"
				data-testid={
					settledWithoutBlock
						? 'transaction-preview-result'
						: undefined
				}
				data-result={
					settledWithoutBlock
						? passed
							? 'success'
							: 'failure'
						: undefined
				}
			>
				{pending && (
					<span className="sr-only" role="status">
						{COPY.sign.previewing}
					</span>
				)}
				{withBlock ? (
					<TransactionPreview
						bytes={bytes}
						analyzer={analyzer}
						analyzerCount={analyzerCount}
						{...simulation}
					/>
				) : pending ? (
					<div className="flex flex-col gap-3 rounded-lg border p-4">
						<SkeletonLine className="w-48" />
						<SkeletonLine className="w-3/4" />
						<SkeletonLine className="w-1/4" />
					</div>
				) : (
					<p className="text-13 whitespace-pre-wrap text-error-foreground">
						{safeDecode(dryRunError || COPY.sign.wouldFail)}
					</p>
				)}
				{!pending && !passed && networkWarning}
			</div>
		</section>
	);
}

function SignedResultDisplay({
	result,
	onStartOver,
}: {
	result: SignedResult;
	onStartOver: () => void;
}) {
	const { digest, failure, signature, network } = result;
	const explorerUrl = digest
		? getExplorerUrl(digest, network)
		: null;

	return (
		<div
			className="flex flex-col gap-5"
			data-testid="signed-result"
			data-result={failure ? 'failure' : 'success'}
			data-signature={signature}
			data-digest={digest || undefined}
		>
			{failure ? (
				<Alert variant="error">
					{COPY.sign.failedPrefix}{' '}
					<span
						className="whitespace-pre-wrap"
						data-testid="signed-result-error"
					>
						{safeDecode(failure.message)}
					</span>
				</Alert>
			) : (
				<Alert variant="success">
					{digest ? COPY.sign.executed : COPY.sign.signed}
				</Alert>
			)}
			{digest ? (
				<ReadOnlyField
					label={COPY.transactionDigest}
					value={digest}
				/>
			) : (
				<ReadOnlyField
					label={content.common.fields.signature}
					value={signature}
				/>
			)}
			<ResultActions
				onReset={onStartOver}
				resetLabel={COPY.sign.startOver}
				resetTestId="start-over-button"
				explorerUrl={explorerUrl}
				copyValue={digest ?? signature}
				copyLabel={
					digest
						? COPY.copyDigest
						: content.common.actions.copySignature
				}
				copyMessage={
					digest
						? TOASTS.digestCopied
						: TOASTS.signatureCopied
				}
			/>
		</div>
	);
}

export default function SigningTool() {
	const [signedResult, setSignedResult] =
		useState<SignedResult | null>(null);
	const [transactionData, setTransactionData] =
		useState('');
	const [unreadable, setUnreadable] = useState(false);
	const [sender, setSender] = useState<string | null>(null);
	const [isSigning, setIsSigning] = useState(false);
	const [isSigningAndExecuting, setIsSigningAndExecuting] =
		useState(false);
	const [acknowledgedKey, setAcknowledgedKey] = useState<
		string | null
	>(null);
	const isSignPending = isSigning || isSigningAndExecuting;

	const network = useCurrentNetwork();
	const dappKit = useDAppKit();
	const currentAccount = useCurrentAccount();
	const { data: multisigs } = useUserMultisigs();

	const {
		dryRun,
		analysis,
		preview,
		reset: resetPreview,
	} = useTransactionPreview();

	// A dry run of an earlier input counts as pending, so its result never
	// stands in for this input's.
	const current = dryRun.variables === transactionData;
	const simulation = current
		? simulationProps(dryRun)
		: pendingSimulation;
	// The bytes this input's dry run simulated, once it settled.
	const simulated = !current
		? undefined
		: dryRun.error instanceof SimulationFailedError
			? dryRun.error.bytes
			: dryRun.data?.bytes;

	// What the preview shows and what is signed, so the digest and Ledger
	// hash the user checked are those of the signed bytes.
	const bytes = useMemo(
		() => previewBytes(transactionData, simulated),
		[transactionData, simulated],
	);

	// The bytes to sign, or the input until it resolves to some.
	const shownData = bytes ?? transactionData;
	const callsAlias = useMemo(
		() => aliasCallsIn(shownData).length > 0,
		[shownData],
	);
	// Holds only for these bytes on this network.
	const acknowledgeKey = `${network}:${shownData}`;
	const acknowledged = acknowledgedKey === acknowledgeKey;
	const canSign =
		!!currentAccount &&
		!isSignPending &&
		(!callsAlias || acknowledged);

	const showActions =
		simulation?.status === 'passed' &&
		!signedResult &&
		!unreadable;

	useEffect(() => {
		resetPreview();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [network]);

	useEffect(() => {
		const timer = setTimeout(() => {
			if (!transactionData.trim()) return;
			// Data the SDK can't read never reaches the dry run.
			try {
				setSender(senderOf(transactionData));
			} catch {
				setUnreadable(true);
				return;
			}
			preview(transactionData);
		}, 250);

		return () => clearTimeout(timer);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [transactionData, network]);

	const handleTransactionDataChange = (value: string) => {
		setTransactionData(value);
		setAcknowledgedKey(null);
		setUnreadable(false);
		setSender(null);
		// Drops a run still in flight too, so its result can't land on the
		// edited data.
		resetPreview();
	};

	const handleSign = async (shouldExecute: boolean) => {
		if (!bytes || !canSign) return;

		const signedOn = network;
		try {
			// Without an acknowledged warning, dapp-kit's client still refuses
			// alias calls.
			const walletTransaction = async () =>
				acknowledged
					? walletJsonAllowingAliasCalls(bytes)
					: Transaction.from(bytes);

			if (shouldExecute) {
				setIsSigningAndExecuting(true);
				const result =
					await dappKit.signAndExecuteTransaction({
						transaction: await walletTransaction(),
					});

				const failed = result.FailedTransaction;
				const txResult = result.Transaction ?? failed;

				setSignedResult({
					digest: txResult?.digest,
					signature: txResult?.signatures[0] ?? '',
					bytes,
					network: signedOn,
					failure: failed
						? {
								message:
									failed.effects?.status.error?.message ||
									content.common.states.failedOnChain,
							}
						: undefined,
				});
			} else {
				setIsSigning(true);
				const result = await dappKit.signTransaction({
					transaction: await walletTransaction(),
				});

				setSignedResult({
					digest: undefined,
					signature: result.signature,
					bytes: result.bytes,
					network: signedOn,
				});
			}
		} catch (error) {
			reportUnexpected(error, {
				source: 'wallet',
				operation: 'signing-tool',
			});
			// The input stays, so the user can retry.
			toast.error(errorMessage(error, TOASTS.signFailed));
		} finally {
			setIsSigning(false);
			setIsSigningAndExecuting(false);
		}
	};

	const handleStartOver = () => {
		setSignedResult(null);
		setAcknowledgedKey(null);
		setTransactionData('');
		setUnreadable(false);
		setSender(null);
		resetPreview();
	};

	// The sender of the bytes to sign, or of the input until there are some.
	const signedSender = useMemo(
		() => (bytes ? senderOf(bytes) : sender),
		[bytes, sender],
	);
	// A sender other than the wallet needs more signatures than this one,
	// so the transaction can only be signed here, not executed.
	const foreignSender =
		!!currentAccount &&
		!!signedSender &&
		signedSender !==
			normalizeSuiAddress(currentAccount.address);
	const senderMultisig = foreignSender
		? multisigs?.find(
				(multisig) =>
					!multisig.refused &&
					normalizeSuiAddress(multisig.address) ===
						signedSender,
			)
		: undefined;

	let signNote: string | undefined;
	if (!currentAccount) {
		signNote = COPY.sign.connectWallet;
	} else if (senderMultisig) {
		signNote = COPY.sign.thresholdNote(
			accountName(senderMultisig),
			thresholdLabel(senderMultisig),
		);
	} else if (foreignSender) {
		signNote = COPY.sign.foreignSender;
	}

	const showPreview =
		!signedResult &&
		!unreadable &&
		(dryRun.isPending || dryRun.data || dryRun.error);

	return (
		<ToolCard>
			<NetworkField />
			<BytesField
				id="transaction-data"
				label={COPY.sign.dataLabel}
				testId="transaction-data-input"
				placeholder={COPY.sign.dataPlaceholder}
				minHeight="min-h-40"
				value={transactionData}
				onChange={handleTransactionDataChange}
				readOnly={!!signedResult || isSignPending}
				error={
					unreadable ? COPY.sign.unreadable : undefined
				}
				errorTestId="transaction-data-error"
			/>

			{!signedResult && !unreadable && (
				<AliasCallsWarning
					bytes={shownData}
					network={network}
					subject="sender"
				/>
			)}

			{showPreview && (
				<PreviewResult
					simulation={simulation}
					dryRunError={
						current ? dryRun.error?.message : undefined
					}
					bytes={bytes}
					analysis={analysis}
				/>
			)}

			{signedResult && (
				<SignedResultDisplay
					result={signedResult}
					onStartOver={handleStartOver}
				/>
			)}

			{showActions && callsAlias && (
				<label className="flex w-fit cursor-pointer items-center gap-2 text-13">
					<Checkbox
						checked={acknowledged}
						onCheckedChange={(checked) =>
							setAcknowledgedKey(
								checked ? acknowledgeKey : null,
							)
						}
						disabled={isSignPending}
						data-testid="acknowledge-alias-calls"
					/>
					{COPY.sign.aliasCalls.acknowledge}
				</label>
			)}

			{showActions && (
				<ToolActions note={signNote} noteTestId="sign-note">
					<Button
						type="button"
						variant="outline"
						onClick={() => handleSign(true)}
						disabled={!canSign || foreignSender}
						className={disabledButton}
						data-testid="sign-and-execute-button"
					>
						<Send />
						{isSigningAndExecuting
							? content.common.states.signing
							: content.common.actions.signAndExecute}
					</Button>
					<Button
						type="button"
						onClick={() => handleSign(false)}
						disabled={!canSign}
						className={disabledButton}
						data-testid="sign-button"
					>
						<PenLine />
						{isSigning
							? content.common.states.signing
							: COPY.sign.sign}
					</Button>
				</ToolActions>
			)}
		</ToolCard>
	);
}
