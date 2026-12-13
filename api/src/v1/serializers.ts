// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import type * as v1 from '@mysten/sagat/v1';
import { type z } from 'zod';

import { ProposalStatus } from '../db/schema';
import { type KeyLabels } from '../loaders/account-keys.loader';
import {
	type AccountEventRecord,
	type ProposerWithLatestEvent,
} from '../services/account-events.service';
import {
	type CheckedAccount,
	type RemovedAccount,
} from '../services/accounts.service';
import { aliasCallsOf } from '../services/onchain-outcomes.service';
import { type CheckedProposal } from '../services/proposals.service';
import {
	memberAnswer,
	type ActingMember,
} from '../services/signers.service';
import { parsePublicKey } from '../utils/pubKey';

// The address of each key a response names, by public key.
export type KeyAddresses = Map<string, string>;

const keyAddress = (
	keys: KeyAddresses,
	publicKey: string,
): string => {
	const known = keys.get(publicKey);
	if (known) return known;
	const address = parsePublicKey(publicKey).toSuiAddress();
	keys.set(publicKey, address);
	return address;
};

export const toV1PublicKeys = (
	keys: KeyAddresses,
): v1.PublicKeys =>
	Object.fromEntries(
		[...keys].map(([publicKey, address]) => [
			address,
			publicKey,
		]),
	);

const toV1AccountEvent = (
	event: AccountEventRecord | null,
): z.input<typeof v1.AccountEventSchema> | null =>
	event && {
		id: event.id,
		action: event.action,
		actor: event.actor,
		subject: event.subject,
		// Stored as JSON; the response schema checks it is an object.
		proof: event.proof as v1.AccountEvent['proof'],
		createdAt: event.createdAt.toISOString(),
	};

const toV1SetMember =
	(keys: KeyAddresses) =>
	(member: {
		publicKey: string;
		weight: number;
		order: number;
	}): z.input<typeof v1.SignerSetMemberSchema> => ({
		address: keyAddress(keys, member.publicKey),
		weight: member.weight,
		order: member.order,
	});

const toV1SignerChange = (
	{ change }: NonNullable<CheckedProposal['signerChange']>,
	labels: KeyLabels,
	keys: KeyAddresses,
): z.input<typeof v1.ProposalSignerChangeSchema> => {
	const old = new Set(
		change?.oldSet.members.map((m) => m.publicKey),
	);
	return {
		removes: change?.oldSet.address ?? null,
		adds: change?.newSet.address ?? null,
		labels: (change?.newSet.members ?? []).flatMap(
			({ publicKey }) => {
				const label = labels.get(publicKey);
				return label && !old.has(publicKey)
					? [
							{
								address: keyAddress(keys, publicKey),
								label,
							},
						]
					: [];
			},
		),
	};
};

type V1ProposalFields = Omit<
	z.input<typeof v1.ProposalListItemSchema>,
	'signedBy'
>;

const toV1ProposalFields = (
	{
		proposal,
		signers,
		sets,
		hasReachedThreshold,
		signerSetsStale,
		signerChange,
	}: Omit<CheckedProposal, 'events'>,
	labels: KeyLabels,
	keys: KeyAddresses,
): V1ProposalFields => ({
	digest: proposal.digest,
	accountAddress: proposal.accountAddress,
	accountName: signers.accountName,
	network: proposal.network,
	kind: signerChange
		? 'signer_change'
		: aliasCallsOf(proposal.transactionBytes).length > 0
			? 'alias_call'
			: 'transaction',
	status: ProposalStatus[
		proposal.status
	] as v1.ProposalStatusName,
	ready: hasReachedThreshold,
	transactionBytes: proposal.transactionBytes,
	proposerAddress: proposal.proposerAddress,
	description: proposal.description,
	createdAt: proposal.createdAt.toISOString(),
	signerSets: [
		...sets.map((set) => ({
			address: set.signerSet.address,
			threshold: set.signerSet.threshold,
			currentWeight: set.currentWeight,
			members: set.signerSet.members.map(
				toV1SetMember(keys),
			),
			acting: true,
			original:
				set.signerSet.address ===
				signers.originalSet?.address,
		})),
		// Listed so the account's address can be rebuilt; counts nothing.
		...(signers.originalSet &&
		!sets.some(
			(set) =>
				set.signerSet.address ===
				signers.originalSet?.address,
		)
			? [
					{
						address: signers.originalSet.address,
						threshold: signers.originalSet.threshold,
						currentWeight: 0,
						members: signers.originalSet.members.map(
							toV1SetMember(keys),
						),
						acting: false,
						original: true,
					},
				]
			: []),
	],
	signerChange:
		signerChange &&
		toV1SignerChange(signerChange, labels, keys),
	executedVia: proposal.executedVia,
	signerSetsStale,
});

export const toV1Proposal = (
	checked: CheckedProposal,
	labels: KeyLabels,
): z.input<typeof v1.ProposalSchema> => {
	const keys: KeyAddresses = new Map();
	return {
		...toV1ProposalFields(checked, labels, keys),
		signatures: checked.proposal.signatures.map(
			(signature) => ({
				signature: signature.signature,
				signedAt: signature.signedAt?.toISOString() ?? null,
			}),
		),
		events: {
			created: toV1AccountEvent(checked.events.created),
			proposer: toV1AccountEvent(checked.events.proposer),
			cancelled: toV1AccountEvent(checked.events.cancelled),
		},
		publicKeys: toV1PublicKeys(keys),
	};
};

export const toV1ProposalListItem = (
	checked: Omit<CheckedProposal, 'events'>,
	labels: KeyLabels,
	keys: KeyAddresses,
): z.input<typeof v1.ProposalListItemSchema> => ({
	...toV1ProposalFields(checked, labels, keys),
	signedBy: checked.proposal.signatures.map((signature) =>
		keyAddress(keys, signature.publicKey),
	),
});

const toV1Member = (
	member: Omit<ActingMember, 'answer'>,
	answer: ActingMember['answer'],
	labels: KeyLabels,
	keys: KeyAddresses,
): z.input<typeof v1.AccountMemberSchema> => ({
	address: keyAddress(keys, member.publicKey),
	weight: member.weight,
	order: member.order,
	answer,
	label: labels.get(member.publicKey) ?? null,
});

export const toV1Account = (
	{
		signerSet,
		labels,
		origin,
		signers,
		signerSetsStale,
	}: Pick<
		CheckedAccount,
		| 'signerSet'
		| 'labels'
		| 'origin'
		| 'signers'
		| 'signerSetsStale'
	>,
	keys: KeyAddresses,
): z.input<typeof v1.AccountSchema> => ({
	address: signerSet.address,
	name: signers.accountName,
	createdBy: origin.draftedBy,
	createdAt: origin.createdAt.toISOString(),
	signerSets: [
		{
			kind: 'signer_set',
			address: signerSet.address,
			threshold: signerSet.threshold,
			members: signerSet.members.map((member) =>
				toV1Member(
					member,
					memberAnswer(member),
					labels,
					keys,
				),
			),
			acting: signers.actingSets.some(
				(set) => set.address === signerSet.address,
			),
			original: true,
		},
		...signers.actingSets
			.filter((set) => set.address !== signerSet.address)
			.map((set) => ({
				...set,
				members: set.members.map((member) =>
					toV1Member(member, member.answer, labels, keys),
				),
				acting: true,
				original: false,
			})),
		...signers.otherSignerSets.map((address) => ({
			kind: 'unknown' as const,
			address,
		})),
	],
	signerSetsStale,
});

export const toV1AccountProposer = (
	proposer: ProposerWithLatestEvent,
): z.input<typeof v1.AccountProposerSchema> => ({
	address: proposer.address,
	addedBy: proposer.addedBy,
	addedAt: proposer.addedAt.toISOString(),
	event: toV1AccountEvent(proposer.event),
});

export const toV1RemovedAccount = (
	removed: RemovedAccount,
	keys: KeyAddresses,
): z.input<typeof v1.RemovedAccountSchema> => ({
	address: removed.accountAddress,
	name: removed.accountName,
	memberAddress: keyAddress(keys, removed.publicKey),
	signerSetAddress: removed.signerSetAddress,
	eventId: removed.eventId,
	removedAt: removed.removedAt.toISOString(),
	transactionDigest: removed.transactionDigest,
});
