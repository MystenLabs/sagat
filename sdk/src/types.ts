// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import type * as v1 from './v1/schemas.js';

export interface AuthConnectRequest {
	signature: string;
	expiry: string;
}

export interface AuthResponse {
	success: boolean;
}

export interface ScriptConnectResponse {
	token: string;
}

export interface AuthCheckResponse {
	authenticated: boolean;
	addresses: Address[];
}

export interface Address {
	address: string;
	publicKey: string;
}

export interface CreateMultisigRequest {
	publicKeys: string[];
	weights: number[];
	threshold: number;
	name?: string;
	/**
	 * Optional names for the keys, aligned with `publicKeys` ("Alice's
	 * Ledger"). Null or blank entries leave a key unlabelled. Labels belong
	 * to the multisig and the key, and can only be set at creation.
	 */
	labels?: (string | null)[];
}

export interface SignedMessageRequest {
	signature: string;
}

export interface MultisigWithMembers extends Multisig {
	members: MultisigMember[];
	totalMembers: number;
	totalWeight: number;
	proposers: Omit<MultisigProposer, 'multisigAddress'>[];
}

export interface Multisig {
	address: string;
	isVerified: boolean;
	threshold: number;
	name: string | null;
	/**
	 * The address of the authenticated key that created the multisig: its
	 * key in the composition when it has one, so it need not be the first
	 * member, and it may not be a member at all. Multisigs created before
	 * the account rotation migration (0009) carry their own address. Null
	 * when unknown.
	 */
	draftedBy: string | null;
	/**
	 * When the multisig was created, as an ISO timestamp. Multisigs created
	 * before the account rotation migration (0009) carry the time that
	 * migration ran. Null when unknown.
	 */
	createdAt: string | null;
}

export interface MultisigMember {
	multisigAddress: string;
	publicKey: string;
	weight: number;
	isAccepted: boolean;
	isRejected: boolean;
	order: number;
	/** The name this multisig gave the key at creation, or null. */
	label: string | null;
}

// Proposal types
export enum ProposalStatus {
	PENDING = 0,
	CANCELLED = 1,
	SUCCESS = 2,
	FAILURE = 3,
}

export interface CreateProposalRequest {
	multisigAddress: string;
	transactionBytes: string;
	signature: string;
	description?: string;
	network: string;
}

// Apps that use Pods as a web wallet

export interface CreateDappConnectionRequest {
	/** The key that connects the app; one of the signed-in keys. */
	publicKey: string;
	origin: string;
	appName: string;
	/** The pods to share. */
	accounts: string[];
}

export interface CreateDappConnectionResponse {
	id: string;
	/** The session token the app keeps. */
	session: string;
}

export interface DappConnection {
	id: string;
	origin: string;
	appName: string;
	publicKey: string;
	accounts: string[];
	createdAt: string;
	lastUsedAt: string | null;
}

export interface VerifyDappSessionRequest {
	session: string;
	origin: string;
	address: string;
	network: string;
}

export interface VerifiedDappSession {
	connectionId: string;
	appName: string;
	origin: string;
	/** The key that connected the app; only it can propose through the session. */
	publicKey: string;
	account: { address: string; label: string | null };
}

export type DappProposalExecution =
	| { status: 'pending' | 'cancelled'; digest: string }
	| {
			status: 'success' | 'failure';
			digest: string;
			bytes: string;
			signature: string;
			effects: string;
	  };

export interface Proposal {
	id: number;
	multisigAddress: string;
	digest: string;
	status: ProposalStatus;
	transactionBytes: string;
	proposerAddress: string;
	description: string | null;
	totalWeight: number;
	currentWeight: number;
	network: string;
	/** When the proposal was created, as an ISO timestamp. */
	createdAt: string;
}

/** A proposal with its signatures */
export interface ProposalWithSignatures extends Proposal {
	signatures: ProposalSignature[];
}

/**
 * A proposal with its signatures and multisig composition,
 * but without the confidential information.
 */
export interface PublicProposal extends Proposal {
	signatures: ProposalSignature[];
	multisig: {
		address: string;
		name?: string | null;
		threshold: number;
		members: {
			publicKey: string;
			weight: number;
			order: number;
		}[];
	};
	events?: ProposalEvents;
}

/** Audit log events of a proposal, null where none exists. */
export type ProposalEvents = Pick<
	v1.ProposalEvents,
	'created' | 'proposer'
>;
/** A signature for a given proposal  */
export interface ProposalSignature {
	proposalId: number;
	publicKey: string;
	signature: string;
}

/** External multisig proposer */
export interface MultisigProposer {
	multisigAddress: string;
	address: string;
	addedBy: string;
	addedAt: string;
	/** The proposer's newest add or remove, null before the audit log. */
	event?: AccountEvent | null;
}

/** An account audit log event, as stored. */
export type AccountEvent = v1.AccountEvent;

/** The default layout for a paginated response */
export interface PaginatedResponse<T> {
	data: T[];
	hasNextPage: boolean;
	nextCursor: string;
}

export interface VoteProposalRequest {
	signature: string;
}

export interface VoteProposalResponse {
	hasReachedThreshold: boolean;
	/** The weight collected so far, the new signature included. */
	currentWeight: number;
}

export interface CancelProposalRequest {
	signature: string;
}

// Address types
export interface Address {
	publicKey: string;
	address: string;
}
