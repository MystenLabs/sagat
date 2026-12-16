// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// What the client returns: each response with the keys it names by address filled in.
import { parseSerializedSignature } from '@mysten/sui/cryptography';
import { publicKeyFromRawBytes } from '@mysten/sui/verify';
import { z } from 'zod';

import { parseKey } from '../signer-change.js';
import {
	AccountDetailsSchema,
	AccountListSchema,
	InvitationListSchema,
	ProposalListSchema,
	ProposalSchema,
	type AccountSchema,
	type ProposalListItemSchema,
	type PublicKeys,
} from './schemas.js';

type KeyOf = (address: string) => string;

/** Checks each key against the address it is filed under, once, before `read` looks any up. */
const withKeys =
	<T extends { publicKeys: PublicKeys }, R>(
		read: (response: T, keyOf: KeyOf) => R,
	) =>
	(response: T, ctx: z.RefinementCtx): R => {
		try {
			const keys = new Map<string, string>();
			for (const [address, value] of Object.entries(
				response.publicKeys,
			)) {
				const key = parseKey(value);
				if (key.toSuiAddress() !== address)
					throw new Error(
						'A key is filed under another address.',
					);
				keys.set(address, key.toSuiPublicKey());
			}
			return read(response, (address) => {
				const key = keys.get(address);
				if (!key) throw new Error('A key is missing.');
				return key;
			});
		} catch (error) {
			ctx.addIssue(String(error));
			return z.NEVER;
		}
	};

const addKeys = <T extends { address: string }>(
	named: T[],
	keyOf: KeyOf,
) =>
	named.map((item) => ({
		...item,
		publicKey: keyOf(item.address),
	}));

const proposalKeys = (
	{
		signerSets,
		signerChange,
	}: Pick<
		z.output<typeof ProposalListItemSchema>,
		'signerSets' | 'signerChange'
	>,
	keyOf: KeyOf,
) => ({
	signerSets: signerSets.map((set) => ({
		...set,
		members: addKeys(set.members, keyOf),
	})),
	signerChange: signerChange && {
		...signerChange,
		labels: addKeys(signerChange.labels, keyOf),
	},
});

// The signature's own key; the table has no say.
function signerOf(signature: string) {
	const parsed = parseSerializedSignature(signature);
	if (parsed.signatureScheme === 'MultiSig')
		throw new Error('A multisig signature has no one key.');
	const key = publicKeyFromRawBytes(
		parsed.signatureScheme,
		parsed.publicKey,
	);
	return {
		address: key.toSuiAddress(),
		publicKey: key.toSuiPublicKey(),
	};
}

const accountKeys = (
	account: z.output<typeof AccountSchema>,
	keyOf: KeyOf,
) => ({
	...account,
	signerSets: account.signerSets.map((set) =>
		set.kind === 'unknown'
			? set
			: { ...set, members: addKeys(set.members, keyOf) },
	),
});

export const ProposalResponse = ProposalSchema.transform(
	withKeys((proposal, keyOf) => {
		const signedBy = proposal.signatures.map(
			({ signature }) => signerOf(signature),
		);
		return {
			...proposal,
			...proposalKeys(proposal, keyOf),
			signatures: proposal.signatures.map(
				(signature, i) => ({
					...signature,
					...signedBy[i],
				}),
			),
			signedBy,
		};
	}),
);

export const ProposalListResponse =
	ProposalListSchema.transform(
		withKeys((list, keyOf) => ({
			...list,
			proposals: list.proposals.map((proposal) => ({
				...proposal,
				...proposalKeys(proposal, keyOf),
				signedBy: proposal.signedBy.map((address) => ({
					address,
					publicKey: keyOf(address),
				})),
			})),
		})),
	);

export const AccountListResponse =
	AccountListSchema.transform(
		withKeys((list, keyOf) => ({
			...list,
			accounts: list.accounts.map((account) =>
				accountKeys(account, keyOf),
			),
			removed: list.removed.map((removed) => ({
				...removed,
				publicKey: keyOf(removed.memberAddress),
			})),
		})),
	);

export const AccountDetailsResponse =
	AccountDetailsSchema.transform(
		withKeys((details, keyOf) => ({
			...details,
			...accountKeys(details, keyOf),
		})),
	);

export const InvitationListResponse =
	InvitationListSchema.transform(
		withKeys((list, keyOf) => ({
			...list,
			invitations: list.invitations.map((account) =>
				accountKeys(account, keyOf),
			),
		})),
	);

export type Proposal = z.output<typeof ProposalResponse>;
export type ProposalList = z.output<
	typeof ProposalListResponse
>;
export type ProposalListItem =
	ProposalList['proposals'][number];
export type ProposalSignature =
	Proposal['signatures'][number];
export type ProposalSignerChange = NonNullable<
	Proposal['signerChange']
>;
export type SignerSet = Proposal['signerSets'][number];
export type SignerSetMember = SignerSet['members'][number];
export type AccountList = z.output<
	typeof AccountListResponse
>;
export type AccountDetails = z.output<
	typeof AccountDetailsResponse
>;
export type InvitationList = z.output<
	typeof InvitationListResponse
>;
export type Account = AccountList['accounts'][number];
export type RemovedAccount = AccountList['removed'][number];
export type AccountSignerSet =
	Account['signerSets'][number];
export type AccountMember = Extract<
	AccountSignerSet,
	{ kind: 'signer_set' }
>['members'][number];
