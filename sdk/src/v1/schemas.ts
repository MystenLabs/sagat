// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	isValidSuiAddress,
	isValidTransactionDigest,
} from '@mysten/sui/utils';
import { z } from 'zod';

export const ErrorBodySchema = z
	.object({ error: z.string() })
	.meta({ id: 'Error', description: 'An error response.' });
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

export const ValidationMessages = {
	InvalidDigest:
		'The transaction digest provided is invalid.',
	InvalidAddress:
		'Invalid address. Must be a valid Sui address.',
	InvalidAppOrigin:
		'The origin must be an https origin, or an http origin on localhost.',
} as const;

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const MAX_APP_ORIGIN_LENGTH = 255;

/**
 * Whether `origin` can be an app's origin in Pods Connect: written as
 * `URL.origin` writes it, and `https`, or `http` on this machine.
 */
export const isAppOrigin = (origin: string) => {
	if (origin.length > MAX_APP_ORIGIN_LENGTH) return false;
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return false;
	}
	return (
		url.origin === origin &&
		(url.protocol === 'https:' ||
			(url.protocol === 'http:' &&
				LOCAL_HOSTS.includes(url.hostname)))
	);
};

export const TransactionDigestSchema = z
	.string()
	.refine(isValidTransactionDigest, {
		message: ValidationMessages.InvalidDigest,
	})
	.meta({ description: 'A Sui transaction digest.' });
export type TransactionDigest = z.infer<
	typeof TransactionDigestSchema
>;

export const SuiAddressSchema = z
	.string()
	.refine(isValidSuiAddress, {
		message: ValidationMessages.InvalidAddress,
	})
	.meta({ description: 'A Sui address.' });
export type SuiAddress = z.infer<typeof SuiAddressSchema>;

export const ProposalSignatureSchema = z
	.object({
		publicKey: z.string(),
		signature: z.string(),
	})
	.meta({ id: 'ProposalSignature' });
export type ProposalSignature = z.infer<
	typeof ProposalSignatureSchema
>;

export const SignerSetMemberSchema = z
	.object({
		publicKey: z.string(),
		weight: z.number().int(),
		order: z.number().int(),
	})
	.meta({ id: 'SignerSetMember' });
export type SignerSetMember = z.infer<
	typeof SignerSetMemberSchema
>;

export const SignerSetSchema = z
	.object({
		address: SuiAddressSchema,
		threshold: z.number().int(),
		currentWeight: z.number().int().meta({
			description:
				'The summed weight of the members that signed; 0 for a set that does not act.',
		}),
		members: z.array(SignerSetMemberSchema),
		acting: z.boolean().meta({
			description:
				"True when the set acts for the account on the proposal's network. For a signer change, true for the set it replaces, the one the proposal is counted against, also once it is no longer pending. False only for the original set when it is listed only so the account's address can be rebuilt: once it was removed there, or beside the set a signer change replaces. A set that does not act counts no signatures.",
		}),
		original: z.boolean().meta({
			description:
				"True for the original set. A convenience: the original set is the one whose members and threshold make up the account's address, so check the address.",
		}),
	})
	.meta({ id: 'SignerSet' });
export type SignerSet = z.infer<typeof SignerSetSchema>;

export const AccountEventSchema = z
	.object({
		id: z.number().int(),
		action: z.string(),
		actor: z.string(),
		subject: z.string().nullable(),
		proof: z
			.record(z.string(), z.unknown())
			.nullable()
			.meta({
				description:
					'The signed proof as stored; older rows can hold older shapes.',
			}),
		createdAt: z.iso.datetime(),
	})
	.meta({
		id: 'AccountEvent',
		description: 'An account audit log event, as stored.',
	});
export type AccountEvent = z.infer<
	typeof AccountEventSchema
>;

export const ProposalEventsSchema = z
	.object({
		// Not `.nullable()`, which makes the shared component nullable in the spec.
		created: AccountEventSchema.or(z.null()).meta({
			description:
				"The proposal's `proposal.created` event.",
		}),
		proposer: AccountEventSchema.or(z.null()).meta({
			description: "The proposer's newest add or remove.",
		}),
		cancelled: AccountEventSchema.or(z.null()).meta({
			description:
				"The proposal's newest `proposal.cancelled` event: who cancelled it and when. A cancel by a proposer removal carries a `caused_by` proof naming the removal's event.",
		}),
	})
	.meta({
		id: 'ProposalEvents',
		description:
			"The proposal's audit log events, for checking who proposed it and who cancelled it. Each is null where none exists.",
	});
export type ProposalEvents = z.infer<
	typeof ProposalEventsSchema
>;

// The same meaning on an account and on a proposal.
const signerSetsStale = z.boolean().meta({
	description:
		'True when the alias set could not be read from the chain, so the signer sets are as last read.',
});

export const ProposalSignerChangeSchema = z
	.object({
		removes: SuiAddressSchema.nullable().meta({
			description:
				'The signer set the change removes. Null when its composition note does not check; such a change is never ready.',
		}),
		adds: SuiAddressSchema.nullable().meta({
			description:
				'The signer set the change adds. Null when its composition note does not check.',
		}),
		labels: z
			.array(
				z.object({
					publicKey: z.string(),
					label: z.string(),
				}),
			)
			.meta({
				description:
					'The account’s labels for the keys the added set brings in, in its order: only the API’s word, for display.',
			}),
	})
	.meta({
		id: 'ProposalSignerChange',
		description:
			'The API’s reading of the signer change in the transaction bytes, which is only its word: a client reads and checks the bytes itself with the SDK (`checkSignerChange`).',
	});
export type ProposalSignerChange = z.infer<
	typeof ProposalSignerChangeSchema
>;

export const ProposalStatusNameSchema = z
	.enum(['PENDING', 'CANCELLED', 'SUCCESS', 'FAILURE'])
	.meta({ id: 'ProposalStatusName' });
export type ProposalStatusName = z.infer<
	typeof ProposalStatusNameSchema
>;

export const ProposalSchema = z
	.object({
		digest: TransactionDigestSchema,
		accountAddress: SuiAddressSchema,
		accountName: z.string().nullable(),
		network: z.string(),
		kind: z
			.enum(['transaction', 'alias_call', 'signer_change'])
			.meta({
				description:
					'`alias_call` for a transaction that calls `0x2::address_alias`, `signer_change` when it also carries a composition note.',
			}),
		status: ProposalStatusNameSchema,
		ready: z.boolean().meta({
			description:
				'True when one of the acting signer sets in signerSets has reached its threshold. Counted against the sets that act now, also for a proposal that is no longer pending, except a signer change; executedVia names what executed it. A pending signer change also needs the signatures of the new signer set for its own threshold.',
		}),
		transactionBytes: z.string(),
		proposerAddress: SuiAddressSchema,
		description: z.string().nullable(),
		createdAt: z.iso.datetime(),
		signatures: z.array(ProposalSignatureSchema).meta({
			description: 'One entry per key that signed.',
		}),
		signerSets: z.array(SignerSetSchema).meta({
			description:
				"The signer sets that act for the account on the proposal's network, now, also for a proposal that is no longer pending; executedVia names what executed it. For a signer change, only the set it replaces: while pending, only while that set acts; once no longer pending, as the change describes it, still flagged acting, since it is the set the proposal was counted against. Then the original set, with acting false, when it is not among them.",
		}),
		signerChange: ProposalSignerChangeSchema.or(
			z.null(),
		).meta({
			description:
				'Non-null exactly when kind is `signer_change`.',
		}),
		events: ProposalEventsSchema,
		executedVia: SuiAddressSchema.nullable().meta({
			description:
				'The address that signed for the account when the proposal was executed, recorded when it is verified. Null until then, or when it could not be read.',
		}),
		origin: z.string().nullable().meta({
			description:
				'The origin of the app that asked for the transaction through Pods Connect, from the app session the proposal was created with. Only the API’s word, and the session is one a signer of the account opened: read the transaction, not the origin. Null for a proposal made without an app session.',
		}),
		signerSetsStale,
	})
	.meta({ id: 'Proposal' });
export type Proposal = z.infer<typeof ProposalSchema>;

export const NetworkSchema = z
	.enum(['mainnet', 'testnet', 'devnet', 'localnet'])
	.meta({ id: 'Network', description: 'A Sui network.' });
export type Network = z.infer<typeof NetworkSchema>;

export const KeyAnswerSchema = z
	.enum(['accepted', 'rejected', 'invited'])
	.meta({
		id: 'KeyAnswer',
		description:
			"A key's answer for the account; `invited` until it answers.",
	});
export type KeyAnswer = z.infer<typeof KeyAnswerSchema>;

export const AccountMemberSchema = z
	.object({
		publicKey: z.string(),
		weight: z.number().int(),
		order: z.number().int(),
		answer: KeyAnswerSchema,
		label: z.string().nullable().meta({
			description: "The account's label for the key.",
		}),
	})
	.meta({ id: 'AccountMember' });
export type AccountMember = z.infer<
	typeof AccountMemberSchema
>;

export const AccountSignerSetSchema = z
	.discriminatedUnion('kind', [
		z.object({
			kind: z.literal('signer_set').meta({
				description: 'A composition the API holds.',
			}),
			address: SuiAddressSchema,
			threshold: z.number().int(),
			members: z.array(AccountMemberSchema),
			acting: z.boolean().meta({
				description:
					"True when the set is in the alias set on the request's network; false only for the original set once it was removed there.",
			}),
			original: z.boolean().meta({
				description:
					"True for the original set. A convenience: the original set is the one whose members and threshold make up the account's address, so check the address.",
			}),
		}),
		z.object({
			kind: z.literal('unknown').meta({
				description:
					'An address in the alias set that the API cannot identify. It can sign for the account.',
			}),
			address: SuiAddressSchema,
		}),
	])
	.meta({ id: 'AccountSignerSet' });
export type AccountSignerSet = z.infer<
	typeof AccountSignerSetSchema
>;

const accountFields = {
	address: SuiAddressSchema,
	name: z.string().nullable(),
	createdBy: SuiAddressSchema,
	createdAt: z.iso.datetime(),
	signerSets: z.array(AccountSignerSetSchema).meta({
		description:
			"One entry per signer set: first the original set, the one at the account's address, then the others in the alias set on the request's network.",
	}),
	signerSetsStale,
};

export const AccountSchema = z
	.object(accountFields)
	.meta({ id: 'Account' });
export type Account = z.infer<typeof AccountSchema>;

export const AccountProposerSchema = z
	.object({
		address: SuiAddressSchema,
		addedBy: SuiAddressSchema,
		addedAt: z.iso.datetime(),
		event: AccountEventSchema.or(z.null()).meta({
			description:
				"The proposer's newest add or remove, or null.",
		}),
	})
	.meta({ id: 'AccountProposer' });
export type AccountProposer = z.infer<
	typeof AccountProposerSchema
>;

const SignerChangeRefSchema = z.object({
	digest: TransactionDigestSchema,
});

export const AccountDetailsSchema = z
	.object({
		...accountFields,
		network: NetworkSchema,
		signerChangesEnabled: z.boolean().meta({
			description:
				'Whether signer changes are enabled for the account on the network.',
		}),
		networksWithDifferentSigners: z
			.array(NetworkSchema)
			.meta({
				description:
					'The other supported networks whose alias set differs from this one.',
			}),
		proposers: z.array(AccountProposerSchema),
		openSignerChange: SignerChangeRefSchema.nullable().meta(
			{
				description:
					'The newest pending signer change on the network that has not expired, or null, as the API reports it; a client reads the transaction from its own node.',
			},
		),
	})
	.meta({ id: 'AccountDetails' });
export type AccountDetails = z.infer<
	typeof AccountDetailsSchema
>;

export const RemovedAccountSchema = z
	.object({
		address: SuiAddressSchema,
		name: z.string().nullable(),
		publicKey: z.string(),
		signerSetAddress: SuiAddressSchema,
		eventId: z.number().int().meta({
			description: 'The `alias.removed` event.',
		}),
		removedAt: z.iso.datetime(),
		transactionDigest:
			TransactionDigestSchema.nullable().meta({
				description:
					'The signer change that removed the set, as the API names it, or null when it names none; a client reads the transaction from its own node.',
			}),
	})
	.meta({
		id: 'RemovedAccount',
		description:
			"An account one of the caller's keys was removed from on the network.",
	});
export type RemovedAccount = z.infer<
	typeof RemovedAccountSchema
>;

export const AccountListSchema = z
	.object({
		network: NetworkSchema,
		accounts: z.array(AccountSchema),
		removed: z.array(RemovedAccountSchema),
	})
	.meta({ id: 'AccountList' });
export type AccountList = z.infer<typeof AccountListSchema>;

export const InvitationListSchema = z
	.object({
		network: NetworkSchema,
		invitations: z.array(AccountSchema),
	})
	.meta({ id: 'InvitationList' });
export type InvitationList = z.infer<
	typeof InvitationListSchema
>;

export const InvitationAnswerRequestSchema = z
	.object({
		signature: z.string(),
		expiry: z.string(),
	})
	.meta({ id: 'InvitationAnswerRequest' });
export type InvitationAnswerRequest = z.infer<
	typeof InvitationAnswerRequestSchema
>;

export const InvitationAnswerSchema = z
	.object({
		accountAddress: SuiAddressSchema,
		publicKey: z.string(),
		answer: z.enum(['accepted', 'rejected']),
	})
	.meta({ id: 'InvitationAnswer' });
export type InvitationAnswer = z.infer<
	typeof InvitationAnswerSchema
>;

export const AccountProposerRequestSchema = z
	.object({
		proposer: SuiAddressSchema,
		signature: z.string(),
		expiry: z.string(),
	})
	.meta({ id: 'AccountProposerRequest' });
export type AccountProposerRequest = z.infer<
	typeof AccountProposerRequestSchema
>;

export const SuccessSchema = z
	.object({ success: z.literal(true) })
	.meta({ id: 'Success' });
export type Success = z.infer<typeof SuccessSchema>;

export const AccountProposerRemovalSchema = z
	.object({
		removed: z.boolean().meta({
			description:
				'Whether this call removed the proposer from the list.',
		}),
		cancelledProposals: z
			.array(TransactionDigestSchema)
			.meta({
				description:
					'The digests of the pending proposals this call cancelled.',
			}),
	})
	.meta({
		id: 'AccountProposerRemoval',
		description:
			'What this call did. A request whose signature is already recorded does nothing.',
	});
export type AccountProposerRemoval = z.infer<
	typeof AccountProposerRemovalSchema
>;

export const CreateProposalRequestSchema = z
	.object({
		accountAddress: SuiAddressSchema,
		transactionBytes: z.string().meta({
			description:
				'The transaction, fully resolved, as base64 BCS bytes.',
		}),
		signature: z.string().meta({
			description:
				"The proposer's signature over the transaction.",
		}),
		description: z.string().optional(),
		labels: z.array(z.string().nullable()).optional().meta({
			description:
				'For a signer change: what the account calls each key of the set it adds, in the order of the composition note. Only keys new to the account are labelled.',
		}),
		appSession: z.string().optional().meta({
			description:
				'The app session of the app that asked for the transaction, from `POST /v1/accounts/{address}/app-sessions`. It has to cover the account on the network. Its origin is stored as the proposal’s `origin`.',
		}),
	})
	.meta({ id: 'CreateProposalRequest' });
export type CreateProposalRequest = z.infer<
	typeof CreateProposalRequestSchema
>;

export const SignatureRequestSchema = z
	.object({ signature: z.string() })
	.meta({ id: 'SignatureRequest' });
export type SignatureRequest = z.infer<
	typeof SignatureRequestSchema
>;

export const ProposalListSchema = z
	.object({
		network: NetworkSchema,
		accountAddress: SuiAddressSchema,
		proposals: z.array(ProposalSchema),
		hasNextPage: z.boolean(),
		nextCursor: z.string().nullable().meta({
			description:
				'Pass as `nextCursor` for the next page. Null when the page is empty.',
		}),
		perPage: z.number().int(),
	})
	.meta({ id: 'ProposalList' });
export type ProposalList = z.infer<
	typeof ProposalListSchema
>;

export const AppSessionAccountSchema = z
	.object({
		address: SuiAddressSchema,
		publicKey: z.string().meta({
			description:
				'The multisig public key of the account’s original signer set, Sui-encoded (with its flag) in base64. Empty when that set does not make up the address.',
		}),
		label: z.string().optional().meta({
			description: 'The account’s name, when it has one.',
		}),
		chains: z.array(z.string()).meta({
			description:
				'`sui:<network>` for each network the API serves.',
		}),
		features: z.array(z.string()).meta({
			description:
				'The wallet standard features the account offers an app: only `sui:signAndExecuteTransaction`.',
		}),
	})
	.meta({ id: 'AppSessionAccount' });
export type AppSessionAccount = z.infer<
	typeof AppSessionAccountSchema
>;

export const CreateAppSessionRequestSchema = z
	.object({
		origin: z
			.string()
			.refine(isAppOrigin, {
				message: ValidationMessages.InvalidAppOrigin,
			})
			.meta({
				description:
					'The origin of the app the session is for, as `new URL(url).origin` gives it: `https`, or `http` on localhost.',
			}),
	})
	.meta({ id: 'CreateAppSessionRequest' });
export type CreateAppSessionRequest = z.infer<
	typeof CreateAppSessionRequestSchema
>;

const appSessionFields = {
	origin: z.string().meta({
		description:
			'The origin of the app the session is for.',
	}),
	accounts: z.array(AppSessionAccountSchema).meta({
		description: 'One entry: the account the app uses.',
	}),
	expiresAt: z.iso.datetime(),
};

export const AppSessionSchema = z
	.object(appSessionFields)
	.meta({
		id: 'AppSession',
		description: 'What an app session says, once checked.',
	});
export type AppSession = z.infer<typeof AppSessionSchema>;

export const CreatedAppSessionSchema = z
	.object({
		session: z.string().meta({
			description:
				'The app session: a signed token the app keeps and sends back as `Authorization: Bearer`. Its claims are the ones a wallet standard window wallet session carries.',
		}),
		...appSessionFields,
	})
	.meta({ id: 'CreatedAppSession' });
export type CreatedAppSession = z.infer<
	typeof CreatedAppSessionSchema
>;

export const ConnectProposalSchema = z
	.object({
		digest: TransactionDigestSchema,
		status: ProposalStatusNameSchema,
		transactionBytes: z.string().meta({
			description:
				'The proposed transaction, as base64 BCS bytes.',
		}),
		execution: z
			.object({
				signature: z.string().meta({
					description:
						'The signature that signed for the account on chain.',
				}),
				effects: z.string().meta({
					description:
						'The transaction’s effects, as base64 BCS bytes.',
				}),
			})
			.nullable()
			.meta({
				description:
					'Read from the chain once the proposal is `SUCCESS` or `FAILURE`. Null until then, and while the node does not have the transaction.',
			}),
	})
	.meta({
		id: 'ConnectProposal',
		description:
			'What an app sees of a proposal it asked for: where it stands and, once executed, its result.',
	});
export type ConnectProposal = z.infer<
	typeof ConnectProposalSchema
>;
