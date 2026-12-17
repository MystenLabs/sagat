// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { findAliasCalls } from '@mysten/sagat';
import {
	TransactionError,
	type SuiClientTypes,
} from '@mysten/sui/client';
import { RpcError } from '@mysten/sui/grpc';
import { Transaction } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../db';
import {
	ProposalStatus,
	SchemaProposals,
	type Proposal,
} from '../db/schema';
import { type DatabaseTransaction } from '../db/transaction';
import {
	MultisigEventType,
	multisigProposalEvents,
} from '../metrics';
import {
	getSuiClient,
	type SuiNetwork,
} from '../utils/client';
import { signerAddressOf } from '../utils/pubKey';

export type OnChainOutcome = {
	status: ProposalStatus.SUCCESS | ProposalStatus.FAILURE;
	// The address that signed for the sender.
	executedVia: string | null;
};

export type Settlement = {
	proposal: Pick<Proposal, 'id' | 'network' | 'digest'>;
	outcome: OnChainOutcome;
};

export const aliasCallsOf = (transactionBytes: string) =>
	findAliasCalls(
		Transaction.from(transactionBytes).getData(),
	);

const onChainOutcomeOf = (
	result: SuiClientTypes.TransactionResult,
): OnChainOutcome => {
	const { status, signatures } =
		result.Transaction ?? result.FailedTransaction;
	// The sender's signature comes first.
	const [senderSignature] = signatures;
	return {
		status:
			result.$kind === 'Transaction' && status.success
				? ProposalStatus.SUCCESS
				: ProposalStatus.FAILURE,
		executedVia: senderSignature
			? signerAddressOf(senderSignature)
			: null,
	};
};

// Sent with a node's answer after it handled the request, so at or ahead of what it saw.
export type NodeWatermarks = {
	epoch: bigint;
	lowestCheckpoint: bigint;
};

export const watermarksOf = (
	meta: Record<string, string | string[]> | undefined,
): NodeWatermarks | null => {
	const epoch = meta?.['x-sui-epoch'];
	const lowest =
		meta?.['x-sui-lowest-available-checkpoint'];
	if (
		typeof epoch !== 'string' ||
		typeof lowest !== 'string' ||
		!/^\d+$/.test(epoch) ||
		!/^\d+$/.test(lowest)
	)
		return null;
	return {
		epoch: BigInt(epoch),
		lowestCheckpoint: BigInt(lowest),
	};
};

// A node without the transaction proves it never ran once it is a whole epoch past the last one it could run in, and still holds every checkpoint since the proposal was created.
export const provesNeverExecuted = ({
	nodeEpoch,
	lastEpoch,
	lowestCheckpointAt,
	createdAt,
}: {
	nodeEpoch: bigint;
	lastEpoch: bigint;
	lowestCheckpointAt: number;
	createdAt: Date;
}) =>
	nodeEpoch >= lastEpoch + 2n &&
	lowestCheckpointAt <= createdAt.getTime();

// The outcome, or for a transaction the node does not have, the watermarks of that answer.
export const lookUpOnChain = async (
	network: SuiNetwork,
	digest: string,
): Promise<
	OnChainOutcome | { notFound: NodeWatermarks | null }
> => {
	try {
		return onChainOutcomeOf(
			await getSuiClient(network).getTransaction({
				digest,
			}),
		);
	} catch (error) {
		if (
			error instanceof TransactionError &&
			error.reason === 'notFound'
		)
			return {
				notFound: watermarksOf(
					error.cause instanceof RpcError
						? error.cause.meta
						: undefined,
				),
			};
		throw error;
	}
};

export const lookUpOnChainOutcome = async (
	network: SuiNetwork,
	digest: string,
): Promise<OnChainOutcome | null> => {
	const result = await lookUpOnChain(network, digest);
	return 'notFound' in result ? null : result;
};

// False when the proposal already had an outcome.
export const recordOnChainOutcome = async (
	executor: Pick<DatabaseTransaction, 'update'>,
	proposal: Pick<Proposal, 'id' | 'network'>,
	outcome: OnChainOutcome,
) => {
	const recorded = await executor
		.update(SchemaProposals)
		.set({
			status: outcome.status,
			executedVia: outcome.executedVia,
		})
		.where(
			and(
				eq(SchemaProposals.id, proposal.id),
				inArray(SchemaProposals.status, [
					ProposalStatus.PENDING,
					ProposalStatus.CANCELLED,
				]),
			),
		)
		.returning({ id: SchemaProposals.id });
	if (recorded.length === 0) return false;

	multisigProposalEvents.inc({
		network: proposal.network,
		event_type:
			outcome.status === ProposalStatus.SUCCESS
				? MultisigEventType.PROPOSAL_SUCCESS
				: MultisigEventType.PROPOSAL_FAILURE,
	});
	return true;
};

// False when the proposal was no longer pending.
export const recordExpired = async (
	executor: Pick<DatabaseTransaction, 'update'>,
	proposal: Pick<Proposal, 'id' | 'network'>,
) => {
	const recorded = await executor
		.update(SchemaProposals)
		.set({ status: ProposalStatus.EXPIRED })
		.where(
			and(
				eq(SchemaProposals.id, proposal.id),
				eq(SchemaProposals.status, ProposalStatus.PENDING),
			),
		)
		.returning({ id: SchemaProposals.id });
	if (recorded.length === 0) return false;

	multisigProposalEvents.inc({
		network: proposal.network,
		event_type: MultisigEventType.PROPOSAL_EXPIRED,
	});
	return true;
};

// The outcome of a transaction's own proposal, if there is one.
export const findOwnSettlement = async (
	network: SuiNetwork,
	result: SuiClientTypes.TransactionResult,
): Promise<Settlement | null> => {
	const { digest, sender } =
		result.Transaction ?? result.FailedTransaction;
	const [proposal] = await db
		.select({
			id: SchemaProposals.id,
			network: SchemaProposals.network,
			digest: SchemaProposals.digest,
		})
		.from(SchemaProposals)
		.where(
			and(
				eq(SchemaProposals.digest, digest),
				eq(SchemaProposals.network, network),
				eq(
					SchemaProposals.accountAddress,
					normalizeSuiAddress(sender),
				),
			),
		);
	return proposal
		? { proposal, outcome: onChainOutcomeOf(result) }
		: null;
};

// Can only over-match: a Move call's BCS holds its module name as a string.
const mayCallAliasModule = sql`position(convert_to('address_alias', 'UTF8') in decode(${SchemaProposals.transactionBytes}, 'base64')) > 0`;

export const findAliasProposals = async (
	executor: Pick<DatabaseTransaction, 'select'>,
	accountAddress: string,
	network: SuiNetwork,
	statuses: ProposalStatus[],
): Promise<Proposal[]> => {
	const candidates = await executor
		.select()
		.from(SchemaProposals)
		.where(
			and(
				eq(SchemaProposals.accountAddress, accountAddress),
				eq(SchemaProposals.network, network),
				inArray(SchemaProposals.status, statuses),
				mayCallAliasModule,
			),
		);
	return candidates.filter(
		(proposal) =>
			aliasCallsOf(proposal.transactionBytes).length > 0,
	);
};
