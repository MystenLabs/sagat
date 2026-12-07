// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// What the proposal page shows, kept free of React: where the proposal
// stands, the Approvals card's rows and lines, the cancel dialog's
// wording and the Activity card's rows.
import {
	proofWeight,
	signerChangeProof,
	signersWhoStay,
	type SignerChange,
} from '@mysten/sagat';
import { formatAddress } from '@mysten/sui/utils';

import { content } from '../content';
import { type AliasRead } from './alias-set';
import {
	changeDifferences,
	changeTitle,
	signerChangeIn,
	suiKey,
	thresholdSummary,
	type Difference,
} from './change-signers';
import { joinList } from './create-multisig';
import { type EpochInfo } from './expiration';
import { isMember } from './proposal-integrity';
import {
	isExternalProposer,
	isProposalExpired,
	missingWeight,
	proposalStatusKey,
	proposalTitle,
	reachesThreshold,
	shownSignerSet,
	type CountedProposal,
	type CountedSignerSet,
	type ProposalStatusKey,
} from './proposalUtils';
import { podAt, type ListedPod } from './signer-sets';
import {
	sameAddress,
	validatePublicKey,
} from './sui-utils';
import { approvalsThresholdLabel } from './threshold';
import {
	gasCost,
	gasLabel,
	readTransactionBytes,
	type SimulatedTransaction,
} from './transaction-preview';

const STATUS = content.proposal.approvals.status;
const NOTES = content.proposal.approvals.notes;
const SIGNER_CHANGE =
	content.proposal.approvals.signerChange;
const REVIEW = content.changeSigners.review;

type PageProposal = Pick<
	CountedProposal,
	| 'status'
	| 'transactionBytes'
	| 'checkedSignerSets'
	| 'signatures'
	| 'proposerAddress'
	| 'createdAt'
	| 'accountAddress'
	| 'signerSets'
>;

/** Each member's address and its key's label, or null when unlabelled. */
export type Labels = Map<string, string | null>;

/** Where the proposal stands, `expired` included once the epoch is known. */
export function proposalPageStatus(
	proposal: Pick<
		PageProposal,
		'status' | 'transactionBytes' | 'checkedSignerSets'
	>,
	epochInfo: EpochInfo | undefined,
): ProposalStatusKey {
	return isProposalExpired(proposal, epochInfo)
		? 'expired'
		: proposalStatusKey(proposal);
}

/** Whether the signatures reached the threshold, executed or not. */
export function thresholdReached(
	status: ProposalStatusKey,
) {
	return (
		status === 'ready' ||
		status === 'executed' ||
		status === 'failed'
	);
}

const addressOf = (publicKey: string) =>
	validatePublicKey(publicKey).address ?? null;

/** A key's label, else its short address. */
function nameOf(address: string | null, labels: Labels) {
	if (!address) return content.common.unknownKey;
	return labels.get(address) || formatAddress(address);
}

const keyName = (publicKey: string, labels: Labels) =>
	nameOf(addressOf(publicKey), labels);

// A name as two names compare: trimmed, spaces collapsed, lower case.
const normalName = (name: string) =>
	name.trim().replace(/\s+/g, ' ').toLowerCase();

type ChangeProposal = Pick<
	CountedProposal,
	'transactionBytes' | 'signerChange'
>;

/** The opened bytes' checked signer change, with its differences and the labels to name its keys by. */
export function checkedChange(
	proposal: ChangeProposal,
	aliases: AliasRead | undefined,
	labels: Labels,
	opened: { pod: string; digest: string },
) {
	return aliases?.kind === 'read'
		? readChange(proposal, aliases.aliases, labels, opened)
		: null;
}

/** `checkedChange` for the change the bytes' own note makes, for a proposal that is no longer open. */
export const noteChange = (
	proposal: ChangeProposal,
	labels: Labels,
	opened: { pod: string; digest: string },
) => readChange(proposal, null, labels, opened);

function readChange(
	{ transactionBytes, signerChange }: ChangeProposal,
	aliases: readonly string[] | null,
	labels: Labels,
	opened: { pod: string; digest: string },
) {
	const change = signerChangeIn(transactionBytes, aliases);
	if (!change) return null;
	// Only the opened proposal's own bytes, sent by the pod.
	const { digest, transaction } = readTransactionBytes(
		transactionBytes,
	);
	if (
		!transaction.sender ||
		!sameAddress(transaction.sender, opened.pod) ||
		digest !== opened.digest
	)
		return null;
	const old = new Set(
		change.oldSet.members.map((m) => m.publicKey),
	);
	const taken = new Set(
		[...labels.values()].map(
			(name) => name && normalName(name),
		),
	);
	// The API's label names only a key the bytes add, never as a current signer; the pod's labels win.
	const merged: Labels = new Map([
		...(signerChange?.labels ?? []).flatMap(
			({ publicKey, label }) => {
				const key = suiKey(publicKey);
				const address = addressOf(key);
				return address &&
					!old.has(key) &&
					!taken.has(normalName(label))
					? [[address, label] as const]
					: [];
			},
		),
		...labels,
	]);
	const list = changeDifferences(change, (key) =>
		keyName(key, merged),
	);
	const summary = thresholdSummary(
		change.oldSet,
		change.newSet,
	);
	return { change, list, summary, labels: merged };
}

/**
 * The change a proposal's page shows: while open, checked against the
 * alias read, under "Changes" with the lines only an open change has (who
 * gets an invitation, what carries over); once no longer open, the bytes'
 * own note, under what it did or would have done.
 */
export function shownChange(
	proposal: ChangeProposal &
		Pick<PageProposal, 'signatures'>,
	status: ProposalStatusKey,
	aliases: AliasRead | undefined,
	labels: Labels,
	opened: { pod: string; digest: string },
) {
	const open = status === 'pending' || status === 'ready';
	const read = open
		? checkedChange(proposal, aliases, labels, opened)
		: noteChange(proposal, labels, opened);
	if (!read) return null;
	return {
		...read,
		heading: open
			? REVIEW.changes
			: status === 'executed'
				? REVIEW.did
				: REVIEW.wouldHave,
		invited: open ? invitedNames(read, proposal) : [],
		carryOver: open,
	};
}

/** Whether the change can't execute without `publicKey`'s signature: its proof stays unmet with every other key of its new set signed. */
export function signatureNeeded(
	change: SignerChange,
	publicKey: string,
) {
	const others = change.newSet.members
		.map((m) => m.publicKey)
		.filter((key) => key !== publicKey);
	return !signerChangeProof(change, others).met;
}

// The keys a change adds that may still get an invitation: not signed (a signer accepts the pod when it executes) and not needed (the hold names those).
function invitedNames(
	{
		change,
		list,
	}: { change: SignerChange; list: Difference[] },
	proposal: Pick<PageProposal, 'signatures'>,
) {
	return list.flatMap(
		({ kind, name, publicKey, newKey }) => {
			const key = kind === 'replace' ? newKey : publicKey;
			return (kind === 'add' || kind === 'replace') &&
				name &&
				key &&
				!hasSigned(proposal, key) &&
				!signatureNeeded(change, key)
				? [name]
				: [];
		},
	);
}

/** The key `address` signs with as a member of a checked change's new set, when the set it replaces doesn't hold it; null otherwise. */
export function newSignerKey(
	change: SignerChange | null,
	address: string | null | undefined,
): string | null {
	if (
		!change ||
		!address ||
		isMember(change.oldSet, address)
	)
		return null;
	return (
		change.newSet.members.find((m) =>
			isMember({ members: [m] }, address),
		)?.publicKey ?? null
	);
}

/** Whether `publicKey` signed the proposal. */
export function hasSigned(
	proposal: Pick<PageProposal, 'signatures'>,
	publicKey: string | null | undefined,
) {
	return (
		!!publicKey &&
		proposal.signatures.some(
			(sig) => sig.publicKey === publicKey,
		)
	);
}

/** The viewer's weight in the signer set; 0 when they are not a member. */
export function yourWeight(
	set: Pick<CountedSignerSet, 'members'>,
	publicKey: string | null | undefined,
) {
	return (
		set.members.find(
			(member) => member.publicKey === publicKey,
		)?.weight ?? 0
	);
}

/** Whether the viewer's signature, still to come, would reach the threshold of a checked set that holds them. */
export function wouldReachThreshold(
	proposal: Pick<PageProposal, 'checkedSignerSets'>,
	publicKey: string | null | undefined,
) {
	return proposal.checkedSignerSets.some((set) => {
		const weight = yourWeight(set, publicKey);
		return (
			weight > 0 &&
			set.currentWeight + weight >= set.threshold
		);
	});
}

export interface ApprovalRow {
	publicKey: string;
	address: string | null;
	label: string | null;
	/** The avatar's letter: the label's first, else the address's first hex digit. */
	initial: string;
	signed: boolean;
	isYou: boolean;
	/** What the row says on its right. */
	state: 'signed' | 'not-signed' | 'not-needed';
}

/**
 * One row per member of the signer set, in composition order. A member
 * who didn't sign is "Not needed" once the threshold is reached, unless
 * the signer change warning names them (`notSigned`).
 */
export function approvalRows(
	set: Pick<CountedSignerSet, 'members'>,
	proposal: Pick<PageProposal, 'signatures'>,
	status: ProposalStatusKey,
	labels: Labels,
	publicKey: string | null | undefined,
	notSigned: readonly string[] = [],
): ApprovalRow[] {
	const reached = thresholdReached(status);
	return [...set.members]
		.sort((a, b) => a.order - b.order)
		.map((member) => {
			const address = addressOf(member.publicKey);
			const label =
				(address && labels.get(address)) || null;
			const signed = hasSigned(proposal, member.publicKey);
			return {
				publicKey: member.publicKey,
				address,
				label,
				initial: (
					(label && [...label.trim()][0]) ||
					address?.charAt(2) ||
					'?'
				).toUpperCase(),
				signed,
				isYou: member.publicKey === publicKey,
				state: signed
					? 'signed'
					: reached && !notSigned.includes(member.publicKey)
						? 'not-needed'
						: 'not-signed',
			};
		});
}

/** A checked signer set's part of the Approvals card, when the proposal has several. */
export interface ApprovalsSignerSet {
	/** Rebuilt from the members and threshold. */
	address: string;
	currentWeight: number;
	threshold: number;
	/** The viewer's pod at the set's address, for a set other than the pod's own. */
	podName: string | null;
	heading: string;
	/** "Threshold reached." while open, else how far the set is from it while pending. */
	line: string | null;
	rows: ApprovalRow[];
}

/** One part per checked signer set in `countSignerSets` order, the first being the main set, each counted on its own. */
export function approvalsSignerSets(
	proposal: Pick<
		PageProposal,
		'checkedSignerSets' | 'signatures' | 'accountAddress'
	>,
	status: ProposalStatusKey,
	labels: Labels,
	publicKey: string | null | undefined,
	pods: readonly ListedPod[],
	notSigned: readonly string[] = [],
): ApprovalsSignerSet[] {
	const open = status === 'pending' || status === 'ready';
	return proposal.checkedSignerSets.map((set) => ({
		address: set.address,
		currentWeight: set.currentWeight,
		threshold: set.threshold,
		podName: sameAddress(
			set.address,
			proposal.accountAddress,
		)
			? null
			: (podAt(pods, set.address)?.name ?? null),
		heading: approvalsThresholdLabel(set),
		// Once ready, a set short of its threshold isn't needed.
		line: !open
			? null
			: reachesThreshold(set)
				? STATUS.reached
				: status === 'pending'
					? STATUS.needs(missingWeight(set))
					: null,
		rows: approvalRows(
			set,
			proposal,
			status,
			labels,
			publicKey,
			notSigned,
		),
	}));
}

/** A checked change's new set as an Approvals part: its members, marked by the proposal's signatures, counted by the new weights against the new threshold. */
export function newSignerSet(
	{ newSet: set }: SignerChange,
	proposal: Pick<PageProposal, 'signatures'>,
	status: ProposalStatusKey,
	labels: Labels,
	publicKey: string | null | undefined,
	notSigned: readonly string[] = [],
): ApprovalsSignerSet {
	const signed = proposal.signatures.map(
		(sig) => sig.publicKey,
	);
	const open = status === 'pending' || status === 'ready';
	const counted = {
		currentWeight: proofWeight(set, signed),
		threshold: set.threshold,
	};
	return {
		address: set.address,
		...counted,
		podName: null,
		heading: approvalsThresholdLabel(set),
		line: !open
			? null
			: reachesThreshold(counted)
				? STATUS.reached
				: STATUS.needs(missingWeight(counted)),
		rows: approvalRows(
			{
				members: set.members.map((m, order) => ({
					...m,
					order,
				})),
			},
			proposal,
			status,
			labels,
			publicKey,
			// Once closed, a new signer who didn't sign reads as not signed.
			open
				? notSigned
				: set.members.map((m) => m.publicKey),
		),
	};
}

/** The folded row's line, only when a folded set reached its threshold or, while pending, misses less than the main set. */
export function foldedSignerSetsLine(
	[main, ...folded]: readonly ApprovalsSignerSet[],
	status: ProposalStatusKey,
): string | null {
	if (!main || (status !== 'pending' && status !== 'ready'))
		return null;
	if (folded.some(reachesThreshold)) return STATUS.reached;
	if (status !== 'pending' || folded.length === 0)
		return null;
	const closest = Math.min(...folded.map(missingWeight));
	return closest < missingWeight(main)
		? STATUS.needs(closest)
		: null;
}

/** The line under the Approvals heading while executing or once ready, none while a signer change's Execute is `held`; a pending count is the main set's `line`. */
export function approvalsStatus(
	status: ProposalStatusKey,
	executing: boolean,
	simulation: SimulationVerdict,
	held = false,
) {
	if (
		executing &&
		(status === 'pending' || status === 'ready')
	)
		return STATUS.executing;
	if (status === 'ready')
		return held
			? null
			: simulation === 'failed'
				? STATUS.reached
				: STATUS.ready;
	if (status === 'executed') return STATUS.executed;
	if (status === 'failed') return STATUS.failed;
	return null;
}

/** What holds an open signer change's Execute: the line to show and the new set's keys that haven't signed; `moved` when the alias read doesn't check the bytes; `addsKey` when the new set holds a key the old one doesn't. */
export interface ChangeHold {
	line: string;
	notSigned: string[];
	moved: boolean;
	addsKey: boolean;
}

/**
 * While an open signer change's new set hasn't signed for its threshold,
 * which holds Execute, what holds it; null otherwise. Without a change
 * checked against the alias read, the bytes' own note decides.
 */
export function changeHold(
	proposal: Pick<PageProposal, 'transactionBytes'> & {
		signatures: readonly { publicKey: string }[];
	},
	status: ProposalStatusKey,
	aliases: AliasRead | undefined,
	labels: Labels,
): ChangeHold | null {
	if (status !== 'pending' && status !== 'ready')
		return null;
	const read = aliases?.kind === 'read';
	const checked = read
		? signerChangeIn(
				proposal.transactionBytes,
				aliases.aliases,
			)
		: null;
	const change =
		checked ??
		signerChangeIn(proposal.transactionBytes, null);
	if (!change) return null;
	const proof = signerChangeProof(
		change,
		proposal.signatures.map((sig) => sig.publicKey),
	);
	if (proof.met) return null;
	// The pod's alias set moved since the bytes were built.
	const moved = read && !checked;
	const names = proof.notSigned.map((key) =>
		keyName(key, labels),
	);
	const addsKey =
		signersWhoStay(change.oldSet, change.newSet).length <
		change.newSet.members.length;
	const body = addsKey
		? SIGNER_CHANGE.body
		: SIGNER_CHANGE.signaturesBody;
	return {
		line: moved
			? SIGNER_CHANGE.moved
			: body(joinList(names, 'and'), names.length),
		notSigned: proof.notSigned,
		moved,
		addsKey,
	};
}

/** Whether a signer change would still be held with `publicKey`'s signature added. */
export function heldAfterSigning(
	proposal: Pick<
		PageProposal,
		'signatures' | 'transactionBytes'
	>,
	status: ProposalStatusKey,
	aliases: AliasRead | undefined,
	publicKey: string | null | undefined,
) {
	return (
		!!publicKey &&
		changeHold(
			{
				transactionBytes: proposal.transactionBytes,
				signatures: [...proposal.signatures, { publicKey }],
			},
			status,
			aliases,
			new Map(),
		) !== null
	);
}

/** What a proposal's status chip says: `waiting`, or `waitingForSignatures` for a change that adds no key, instead of `ready` while a signer change's Execute is held. */
export type ShownStatus =
	ProposalStatusKey | 'waiting' | 'waitingForSignatures';

export const shownStatus = (
	status: ProposalStatusKey,
	hold: ChangeHold | null,
): ShownStatus =>
	status === 'ready' && hold
		? hold.addsKey
			? 'waiting'
			: 'waitingForSignatures'
		: status;

type ListedProposal = Pick<
	CountedProposal,
	| 'transactionBytes'
	| 'signerChange'
	| 'accountAddress'
	| 'digest'
>;

/** A listed proposal's title: its signer change's, read as its page reads it, checked while open and from the bytes' note once closed; otherwise its description or digest. */
export function listedTitle(
	proposal: ListedProposal &
		Pick<CountedProposal, 'description'>,
	status: ProposalStatusKey,
	aliases: AliasRead | undefined,
	labels: Labels,
) {
	const opened = {
		pod: proposal.accountAddress,
		digest: proposal.digest,
	};
	const read =
		status === 'pending' || status === 'ready'
			? checkedChange(proposal, aliases, labels, opened)
			: noteChange(proposal, labels, opened);
	return read?.list
		? changeTitle(read.list)
		: proposalTitle(proposal);
}

/**
 * Which cancel dialog the viewer gets: `alone` when nobody else signed,
 * so no one else loses anything; `others` otherwise.
 */
export function cancelVariant(
	proposal: Pick<PageProposal, 'signatures'>,
	publicKey: string | null | undefined,
): 'alone' | 'others' {
	return proposal.signatures.some(
		(sig) => sig.publicKey !== publicKey,
	)
		? 'others'
		: 'alone';
}

/** The gas a dry run or the executed transaction used, as a cost, "0.0041 SUI"; null without one or for a rebate. */
export function gasEstimate(
	result:
		| Pick<SimulatedTransaction, 'effects'>
		| null
		| undefined,
) {
	if (!result) return null;
	const cost = gasCost(result.effects.gasUsed);
	return cost > 0n ? gasLabel(cost) : null;
}

export type SimulationVerdict =
	| 'pending'
	| 'passed'
	| 'failed'
	/** No dry run result (not run, offline, a timeout): no verdict. */
	| 'unknown';

export interface ApprovalsNoteInput {
	proposal: Pick<
		PageProposal,
		'checkedSignerSets' | 'signatures'
	>;
	status: ProposalStatusKey;
	labels: Labels;
	publicKey: string | null | undefined;
	/**
	 * `member` can act; `newSigner` can only sign, as a member of a
	 * checked change's new set (`newSignerKey`); `elsewhere` is either of
	 * them on another network than the proposal's, whom the network
	 * banner speaks to; `outsider` isn't a member, or isn't connected.
	 */
	viewer: 'member' | 'newSigner' | 'elsewhere' | 'outsider';
	simulation: SimulationVerdict;
	/** The Execute after signing box is ticked. */
	executeAfterSigning: boolean;
	executing: boolean;
	/** The dry run's gas cost, from `gasEstimate`. */
	gas: string | null;
	/** A signer change's Execute is held, from `changeHold`, pending or ready. */
	held?: boolean;
	/** A signer change would still be held with the viewer's signature added, from `heldAfterSigning`. */
	heldAfterYours?: boolean;
}

/** The note under the Approvals card's actions. */
export function approvalsNote({
	proposal,
	status,
	labels,
	publicKey,
	viewer,
	simulation,
	executeAfterSigning,
	executing,
	gas,
	held = false,
	heldAfterYours = false,
}: ApprovalsNoteInput): string | null {
	if (executing) return NOTES.executing;
	if (status === 'executed') return null;
	if (status === 'failed') return NOTES.failed;
	if (status === 'cancelled') return NOTES.cancelled;
	if (viewer === 'outsider') return NOTES.outsider;
	if (viewer === 'elsewhere' || viewer === 'newSigner')
		return null;
	if (status === 'expired') return NOTES.expired;

	if (status === 'ready') {
		if (held) return null;
		if (simulation === 'failed') return NOTES.readyFailing;
		return gas ? NOTES.gasPaidAbout(gas) : NOTES.gasPaid;
	}

	// Pending.
	const shown = shownSignerSet(proposal.checkedSignerSets);
	if (!shown) return null;
	const missing = missingWeight(shown);
	// The signer change warning names who a held change still needs.
	if (hasSigned(proposal, publicKey))
		return held
			? null
			: waitingNote(proposal, labels, publicKey);
	if (simulation === 'pending') return null;
	if (simulation === 'failed') return NOTES.signingFailing;
	if (simulation === 'unknown') return NOTES.notSimulated;
	if (
		!heldAfterYours &&
		wouldReachThreshold(proposal, publicKey)
	)
		return executeAfterSigning
			? NOTES.reachesThresholdGas
			: NOTES.reachesThreshold;
	const after = missing - yourWeight(shown, publicKey);
	return after > 0 ? NOTES.needsAfterYours(after) : null;
}

/** "Not enough gas." → "Not enough gas", so a sentence can follow. */
export function trimPeriod(message: string) {
	return message.trim().replace(/\.$/, '');
}

/** ": Not enough gas" to follow a clause, or nothing without a message. */
export function withReason(message: string): string {
	return message ? `: ${trimPeriod(message)}` : '';
}

// More signers than this go unnamed in the waiting note.
const MAX_NAMED_SIGNERS = 3;

/**
 * Once the viewer signed: who can still approve it, by name when in
 * every checked set any one of the others is enough (up to three of
 * them, each named once), else the weight the closest set still misses.
 */
function waitingNote(
	proposal: Pick<
		PageProposal,
		'checkedSignerSets' | 'signatures'
	>,
	labels: Labels,
	publicKey: string | null | undefined,
) {
	const sets = proposal.checkedSignerSets.map((set) => ({
		missing: missingWeight(set),
		others: [...set.members]
			.sort((a, b) => a.order - b.order)
			.filter(
				(member) =>
					member.publicKey !== publicKey &&
					!hasSigned(proposal, member.publicKey),
			),
	}));
	if (
		sets.every(
			({ missing, others }) =>
				others.length > 0 &&
				others.every((member) => member.weight >= missing),
		)
	) {
		const keys = [
			...new Set(
				sets.flatMap(({ others }) =>
					others.map((member) => member.publicKey),
				),
			),
		];
		if (keys.length > MAX_NAMED_SIGNERS)
			return NOTES.waiting.anyOther;
		const names = keys.map((key) => keyName(key, labels));
		return names.length === 1
			? NOTES.waiting.one(names[0])
			: NOTES.waiting.anyOneOf(joinList(names, 'or'));
	}
	return NOTES.waiting.needs(
		Math.min(...sets.map(({ missing }) => missing)),
	);
}

export interface ActivityRow {
	key: string;
	text: string;
	/** When it happened, when known. */
	at: string | number | null;
	/** The dot: earlier rows, the latest one, or a failure or cancellation. */
	tone: 'past' | 'latest' | 'error';
}

type PageSignature = PageProposal['signatures'][number];

/**
 * The signature after which a checked set first met its threshold,
 * walking them in time order with the proposer's at creation; null
 * when no set gets there.
 */
function thresholdSignature(
	proposal: PageProposal,
	proposerSignature: PageSignature | undefined,
	others: PageSignature[],
): PageSignature | null {
	const weights = proposal.checkedSignerSets.map(() => 0);
	for (const sig of proposerSignature
		? [proposerSignature, ...others]
		: others) {
		proposal.checkedSignerSets.forEach((set, i) => {
			weights[i] += yourWeight(set, sig.publicKey);
		});
		if (
			proposal.checkedSignerSets.some(
				(set, i) => weights[i] >= set.threshold,
			)
		)
			return sig;
	}
	return null;
}

const signedTime = (sig: PageSignature) =>
	sig.signedAt ? Date.parse(sig.signedAt) : 0;

/**
 * What happened to the proposal, oldest first: who proposed it (and
 * signed it, when they signed with it), every other signature, the
 * threshold when reached, and how it ended. A signature recorded
 * before times were kept, and the threshold it led to, show no time;
 * a proposer who signed later is shown like any other signer.
 */
export function activityRows({
	proposal,
	status,
	labels,
	currentAddress,
	confirmedAt = null,
}: {
	proposal: PageProposal;
	status: ProposalStatusKey;
	labels: Labels;
	/** The viewer's address, named "(you)". */
	currentAddress: string | null | undefined;
	/** When the transaction landed, for an executed or failed proposal. */
	confirmedAt?: number | null;
}): ActivityRow[] {
	const copy = content.proposal.activity;
	const name = (address: string | null) => {
		const base = nameOf(address, labels);
		return address && address === currentAddress
			? copy.you(base)
			: base;
	};
	// Marked like the header: "(you)" first, else "(external)".
	const proposer =
		proposal.proposerAddress !== currentAddress &&
		isExternalProposer(proposal)
			? copy.external(name(proposal.proposerAddress))
			: name(proposal.proposerAddress);

	// Signed with the proposal: same transaction, so same time.
	const proposerSignature = proposal.signatures.find(
		(sig) =>
			addressOf(sig.publicKey) ===
				proposal.proposerAddress &&
			(!sig.signedAt ||
				sig.signedAt === proposal.createdAt),
	);
	// Untimed signatures predate every timed one.
	const others = proposal.signatures
		.filter((sig) => sig !== proposerSignature)
		.sort((a, b) => signedTime(a) - signedTime(b));
	const reachedBy = thresholdSignature(
		proposal,
		proposerSignature,
		others,
	);
	const threshold = {
		key: 'threshold',
		text: copy.thresholdReached,
		at:
			reachedBy === proposerSignature
				? proposal.createdAt
				: (reachedBy?.signedAt ?? null),
	};

	const rows: Omit<ActivityRow, 'tone'>[] = [
		{
			key: 'proposed',
			text: proposerSignature
				? copy.proposedAndSigned(proposer)
				: copy.proposed(proposer),
			at: proposal.createdAt,
		},
	];
	if (reachedBy && reachedBy === proposerSignature)
		rows.push(threshold);
	for (const sig of others) {
		rows.push({
			key: `signed-${sig.publicKey}`,
			text: copy.signedBy(name(addressOf(sig.publicKey))),
			at: sig.signedAt,
		});
		if (sig === reachedBy) rows.push(threshold);
	}
	// A closed proposal is counted against today's sets, so its status speaks first.
	if (
		!reachedBy &&
		(thresholdReached(status) ||
			proposal.checkedSignerSets.some(reachesThreshold))
	)
		rows.push(threshold);

	const end = {
		executed: { text: copy.executed, at: confirmedAt },
		failed: { text: copy.failed, at: confirmedAt },
		cancelled: { text: copy.cancelled, at: null },
		expired: { text: copy.expired, at: null },
	} as const;
	if (status in end)
		rows.push({
			key: status,
			...end[status as keyof typeof end],
		});

	return rows.map((row, i) => ({
		...row,
		tone:
			row.key === 'failed' || row.key === 'cancelled'
				? 'error'
				: i === rows.length - 1
					? 'latest'
					: 'past',
	}));
}
