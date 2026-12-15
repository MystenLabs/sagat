// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { type Keypair } from '@mysten/sui/cryptography';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MLDSA65Keypair } from '@mysten/sui/keypairs/mldsa65';
import { Secp256k1Keypair } from '@mysten/sui/keypairs/secp256k1';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import {
	Inputs,
	Transaction,
	TransactionDataBuilder,
} from '@mysten/sui/transactions';
import {
	fromBase64,
	toBase58,
	toBase64,
} from '@mysten/sui/utils';
import { describe, expect, test } from 'bun:test';

import {
	buildSignerChange,
	deriveAliasesObjectId,
	PersonalMessages,
	verifyAcceptedBySignerChange,
	verifyAccountEvent,
	verifyProposalCreated,
	verifyProposalProposer,
	verifyProposer,
	type AccountEvent,
	type PublicProposal,
} from '../src/index.js';

const member = new Ed25519Keypair();
const otherMember = new Secp256k1Keypair();
const outsider = new Ed25519Keypair();
const proposer = new Ed25519Keypair().toSuiAddress();
const accountAddress = `0x${'ab'.repeat(32)}`;
const members = [member, otherMember].map((k) => ({
	publicKey: k.getPublicKey().toSuiPublicKey(),
}));
const context = { accountAddress, members };
const expiry = '2026-11-16T10:00:00.000Z';
const createdAt = '2026-11-16T09:55:00.000Z';

const signProposerChange = async (
	signer: Keypair,
	action: 'proposer.added' | 'proposer.removed',
	signedExpiry: string = expiry,
	subject = proposer,
): Promise<AccountEvent> => {
	const add = action === 'proposer.added';
	const message = (
		add
			? PersonalMessages.addMultisigProposer
			: PersonalMessages.removeMultisigProposer
	)(subject, accountAddress, signedExpiry);
	const { signature } = await signer.signPersonalMessage(
		new TextEncoder().encode(message),
	);
	return {
		id: 1,
		action,
		actor: signer.toSuiAddress(),
		subject,
		proof: {
			kind: add ? 'proposer.add' : 'proposer.remove',
			version: 1,
			signature,
			expiry: signedExpiry,
		},
		createdAt,
	};
};

const signAnswer = async (
	signer: Keypair,
	action: 'account.accepted' | 'account.rejected',
): Promise<AccountEvent> => {
	const accept = action === 'account.accepted';
	const message = (
		accept
			? PersonalMessages.acceptAccountInvitation
			: PersonalMessages.rejectAccountInvitation
	)(accountAddress, expiry);
	const { signature } = await signer.signPersonalMessage(
		new TextEncoder().encode(message),
	);
	return {
		id: 3,
		action,
		actor: signer.toSuiAddress(),
		subject: null,
		proof: {
			kind: accept ? 'account.accept' : 'account.reject',
			version: 1,
			signature,
			expiry,
		},
		createdAt,
	};
};

// A transfer's bytes and digest, sent by the given address.
const buildTransaction = async (sender: string) => {
	const tx = new Transaction();
	tx.setSender(sender);
	tx.setGasPayment([
		{
			objectId: '0x2',
			version: '1',
			digest: toBase58(new Uint8Array(32)),
		},
	]);
	tx.setGasPrice(1000);
	tx.setGasBudget(10_000_000);
	tx.transferObjects([tx.gas], '0x3');
	const bytes = await tx.build();
	return {
		transactionBytes: toBase64(bytes),
		digest:
			TransactionDataBuilder.getDigestFromBytes(bytes),
	};
};

const { transactionBytes, digest } =
	await buildTransaction(accountAddress);

const signCreated = async (
	signer: Keypair,
	proposerAddress = signer.toSuiAddress(),
	transaction = { transactionBytes, digest },
) => {
	const { signature } = await signer.signTransaction(
		fromBase64(transaction.transactionBytes),
	);
	const event: AccountEvent = {
		id: 2,
		action: 'proposal.created',
		actor: signer.toSuiAddress(),
		subject: transaction.digest,
		proof: {
			kind: 'proposal.create',
			version: 1,
			signature,
		},
		createdAt,
	};
	return {
		event,
		proposal: {
			...transaction,
			proposerAddress,
			multisigAddress: accountAddress,
		},
	};
};

describe('verifyAccountEvent', () => {
	test('verifies a proposer add signed by a member', async () => {
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		expect(
			await verifyAccountEvent(event, context),
		).toEqual({
			status: 'verified',
			signer: member.toSuiAddress(),
			createdAt,
		});
	});

	test('verifies a proposer removal signed by a Secp256k1 member', async () => {
		const event = await signProposerChange(
			otherMember,
			'proposer.removed',
		);
		const result = await verifyAccountEvent(event, context);
		expect(result.status).toBe('verified');
		expect(result.signer).toBe(otherMember.toSuiAddress());
	});

	test('is invalid when the signature is not over the rebuilt message', async () => {
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		event.subject = new Ed25519Keypair().toSuiAddress();
		expect(
			(await verifyAccountEvent(event, context)).status,
		).toBe('invalid');
	});

	test('is invalid when the signer is not the actor', async () => {
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		event.actor = otherMember.toSuiAddress();
		expect(
			(await verifyAccountEvent(event, context)).status,
		).toBe('invalid');
	});

	test('is invalid when the signer is not a member', async () => {
		const event = await signProposerChange(
			outsider,
			'proposer.added',
		);
		expect(
			await verifyAccountEvent(event, context),
		).toEqual({
			status: 'invalid',
			signer: null,
			createdAt,
		});
	});

	test('is unverified without an event', async () => {
		expect(await verifyAccountEvent(null, context)).toEqual(
			{
				status: 'unverified',
				signer: null,
				createdAt: null,
			},
		);
	});

	test('is unverified when the proof is null', async () => {
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		event.proof = null;
		expect(
			(await verifyAccountEvent(event, context)).status,
		).toBe('unverified');
	});

	test('is unverified for an unknown proof version', async () => {
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		event.proof = { ...event.proof, version: 2 };
		expect(
			(await verifyAccountEvent(event, context)).status,
		).toBe('unverified');
	});

	test('is unverified for a signature scheme it can’t check offline', async () => {
		const multisig = MultiSigPublicKey.fromPublicKeys({
			threshold: 1,
			publicKeys: [
				{ publicKey: member.getPublicKey(), weight: 1 },
			],
		});
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		event.actor = multisig.toSuiAddress();
		event.proof!.signature =
			multisig.combinePartialSignatures([
				String(event.proof?.signature),
			]);
		expect(
			(await verifyAccountEvent(event, context)).status,
		).toBe('unverified');
	});

	test('is unverified for a numeric expiry', async () => {
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		event.proof = { ...event.proof, expiry: 1763287200000 };
		expect(
			(await verifyAccountEvent(event, context)).status,
		).toBe('unverified');
	});

	test('is unverified when the subject isn’t a string', async () => {
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		event.subject = { toString: null } as unknown as string;
		expect(
			(await verifyAccountEvent(event, context)).status,
		).toBe('unverified');
	});

	test('is invalid when the proposal’s account isn’t a string', async () => {
		const { event: created } = await signCreated(outsider);
		const proposerEvent = await signProposerChange(
			member,
			'proposer.added',
			expiry,
			outsider.toSuiAddress(),
		);
		const status = await verifyProposalProposer(
			{
				digest,
				transactionBytes,
				proposerAddress: outsider.toSuiAddress(),
				multisigAddress: { toString: null },
				events: { created, proposer: proposerEvent },
				signatures: [],
			} as unknown as PublicProposal,
			{ members },
		);
		expect(status).toBe('invalid');
	});
	test('verifies an account accept and reject signed by a key in no set', async () => {
		for (const action of [
			'account.accepted',
			'account.rejected',
		] as const) {
			const event = await signAnswer(outsider, action);
			expect(
				await verifyAccountEvent(event, context),
			).toEqual({
				status: 'verified',
				signer: outsider.toSuiAddress(),
				createdAt,
			});
		}
	});

	test('verifies an answer signed by an ML-DSA key', async () => {
		const pq = MLDSA65Keypair.generate();
		const event = await signAnswer(pq, 'account.accepted');
		expect(
			await verifyAccountEvent(event, context),
		).toEqual({
			status: 'verified',
			signer: pq.toSuiAddress(),
			createdAt,
		});
	});

	test('is invalid when an ML-DSA answer was signed for another account', async () => {
		const event = await signAnswer(
			MLDSA65Keypair.generate(),
			'account.accepted',
		);
		expect(
			(
				await verifyAccountEvent(event, {
					...context,
					accountAddress: `0x${'cd'.repeat(32)}`,
				})
			).status,
		).toBe('invalid');
	});

	test('is invalid when the answer was signed for another account, or as an accept for a rejection', async () => {
		const event = await signAnswer(
			outsider,
			'account.accepted',
		);
		expect(
			(
				await verifyAccountEvent(event, {
					...context,
					accountAddress: `0x${'cd'.repeat(32)}`,
				})
			).status,
		).toBe('invalid');

		event.action = 'account.rejected';
		event.proof = {
			...event.proof,
			kind: 'account.reject',
		};
		expect(
			(await verifyAccountEvent(event, context)).status,
		).toBe('invalid');
	});
});

describe('verifyAcceptedBySignerChange', () => {
	const [k1, k2, k3, added, other] = Array.from(
		{ length: 5 },
		() => new Ed25519Keypair(),
	);
	const compositionOf = (keys: Keypair[]) => ({
		threshold: 2,
		members: keys.map((key) => ({
			publicKey: key.getPublicKey().toSuiPublicKey(),
			weight: 1,
		})),
	});
	const S1 = compositionOf([k1, k2, k3]);
	const A = MultiSigPublicKey.fromPublicKeys({
		threshold: 2,
		publicKeys: [k1, k2, k3].map((key) => ({
			publicKey: key.getPublicKey(),
			weight: 1,
		})),
	}).toSuiAddress();

	// A's change from S1 to k1, k2 and `newKey`, signed by `signer`, and the row for `newKey`.
	const signedChange = async (
		newKey: Keypair,
		signer: Keypair,
	) => {
		const tx = new Transaction();
		tx.setSender(A);
		tx.setGasPrice(1000);
		tx.setGasBudget(10_000_000);
		tx.setGasPayment([
			{
				objectId: '0x99',
				version: '1',
				digest: toBase58(new Uint8Array(32).fill(1)),
			},
		]);
		tx.object(
			Inputs.SharedObjectRef({
				objectId: deriveAliasesObjectId(A),
				initialSharedVersion: 1,
				mutable: true,
			}),
		);
		buildSignerChange(tx, {
			account: A,
			aliases: [A],
			oldSet: A,
			newSet: compositionOf([k1, k2, newKey]),
			known: [S1],
			chain: toBase58(new Uint8Array(32).fill(7)),
			epoch: 5,
		});
		const bytes = await tx.build({
			restrictedMoveCalls: [],
		});
		const { signature } =
			await signer.signTransaction(bytes);
		const proposal = {
			digest:
				TransactionDataBuilder.getDigestFromBytes(bytes),
			accountAddress: A,
			transactionBytes: toBase64(bytes),
		};
		const event: AccountEvent = {
			id: 4,
			action: 'account.accepted',
			actor: added.toSuiAddress(),
			subject: proposal.digest,
			proof: {
				kind: 'signer_change.sign',
				version: 1,
				signature,
			},
			createdAt,
		};
		return { event, proposal };
	};

	test('verifies a key’s signature over the change that adds it, which verifyAccountEvent leaves unverified', async () => {
		const { event, proposal } = await signedChange(
			added,
			added,
		);
		expect(
			await verifyAcceptedBySignerChange(event, proposal, {
				accountAddress: A,
			}),
		).toEqual({
			status: 'verified',
			signer: added.toSuiAddress(),
			createdAt,
		});
		expect(
			(
				await verifyAccountEvent(event, {
					accountAddress: A,
					members: [],
				})
			).status,
		).toBe('unverified');
	});

	test('is invalid when the change adds another key', async () => {
		const { event, proposal } = await signedChange(
			other,
			added,
		);
		expect(
			(
				await verifyAcceptedBySignerChange(
					event,
					proposal,
					{
						accountAddress: A,
					},
				)
			).status,
		).toBe('invalid');
	});

	test('is invalid when the signature is another key’s', async () => {
		const { event, proposal } = await signedChange(
			added,
			other,
		);
		expect(
			(
				await verifyAcceptedBySignerChange(
					event,
					proposal,
					{
						accountAddress: A,
					},
				)
			).status,
		).toBe('invalid');
	});

	test('is invalid on another account’s log', async () => {
		const { event, proposal } = await signedChange(
			added,
			added,
		);
		expect(
			(
				await verifyAcceptedBySignerChange(
					event,
					proposal,
					{
						accountAddress: other.toSuiAddress(),
					},
				)
			).status,
		).toBe('invalid');
	});

	test('is invalid for a key the change keeps', async () => {
		const { event, proposal } = await signedChange(
			added,
			k1,
		);
		expect(
			(
				await verifyAcceptedBySignerChange(
					{ ...event, actor: k1.toSuiAddress() },
					proposal,
					{ accountAddress: A },
				)
			).status,
		).toBe('invalid');
	});
});

describe('verifyProposer', () => {
	test('verifies a member proposer by membership alone', async () => {
		const result = await verifyProposer({
			proposer: otherMember.toSuiAddress(),
			event: null,
			...context,
		});
		expect(result.status).toBe('verified');
	});

	test('verifies an external proposer by their add event', async () => {
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		const result = await verifyProposer({
			proposer,
			event,
			...context,
		});
		expect(result.status).toBe('verified');
	});

	test('is unverified for a non-member with no event', async () => {
		const result = await verifyProposer({
			proposer,
			event: null,
			...context,
		});
		expect(result.status).toBe('unverified');
	});

	test('is unverified when the newest event is a removal', async () => {
		const event = await signProposerChange(
			member,
			'proposer.removed',
		);
		const result = await verifyProposer({
			proposer,
			event,
			...context,
		});
		expect(result.status).toBe('unverified');
	});

	test('is invalid when a removal’s signature doesn’t check out', async () => {
		// Signed for another subject, served as this proposer's.
		const event = await signProposerChange(
			member,
			'proposer.removed',
			expiry,
			outsider.toSuiAddress(),
		);
		event.subject = proposer;
		const result = await verifyProposer({
			proposer,
			event,
			...context,
		});
		expect(result.status).toBe('invalid');
	});

	test('is invalid when the event names another proposer', async () => {
		const event = await signProposerChange(
			member,
			'proposer.added',
		);
		const result = await verifyProposer({
			proposer: outsider.toSuiAddress(),
			event,
			...context,
		});
		expect(result.status).toBe('invalid');
	});
});

describe('verifyProposalCreated', () => {
	test('verifies the proposer’s signature over the transaction bytes', async () => {
		const { event, proposal } = await signCreated(outsider);
		expect(
			await verifyProposalCreated(event, proposal),
		).toEqual({
			status: 'verified',
			signer: outsider.toSuiAddress(),
			createdAt,
		});
	});

	test('is unverified when the proof has no signature', async () => {
		const { event, proposal } = await signCreated(outsider);
		const { signature: _, ...unsigned } = event.proof!;
		expect(
			(
				await verifyProposalCreated(
					{ ...event, proof: unsigned },
					proposal,
				)
			).status,
		).toBe('unverified');
	});

	test('is invalid when someone other than the proposer signed', async () => {
		const { event, proposal } = await signCreated(
			outsider,
			proposer,
		);
		event.actor = proposer;
		expect(
			(await verifyProposalCreated(event, proposal)).status,
		).toBe('invalid');
	});

	test('is invalid when the actor is not the proposal’s proposer', async () => {
		const { event, proposal } = await signCreated(
			outsider,
			proposer,
		);
		expect(
			(await verifyProposalCreated(event, proposal)).status,
		).toBe('invalid');
	});

	test('is invalid when the event names another digest', async () => {
		const { event, proposal } = await signCreated(outsider);
		event.subject = 'AnotherDigest';
		expect(
			(await verifyProposalCreated(event, proposal)).status,
		).toBe('invalid');
	});

	test('is invalid when the proposal names another digest', async () => {
		const { event, proposal } = await signCreated(outsider);
		proposal.digest = 'AnotherDigest';
		expect(
			(await verifyProposalCreated(event, proposal)).status,
		).toBe('invalid');
	});

	test('is invalid when the digest does not match the bytes', async () => {
		const { event, proposal } = await signCreated(outsider);
		event.subject = 'AnotherDigest';
		proposal.digest = 'AnotherDigest';
		expect(
			(await verifyProposalCreated(event, proposal)).status,
		).toBe('invalid');
	});

	test('is invalid when the bytes are sent by another account', async () => {
		const { event, proposal } = await signCreated(
			outsider,
			undefined,
			await buildTransaction(outsider.toSuiAddress()),
		);
		expect(
			(await verifyProposalCreated(event, proposal)).status,
		).toBe('invalid');
	});
});

describe('verifyProposalProposer', () => {
	const proposalOf = (
		proposerAddress: string,
		events: PublicProposal['events'],
		signatures: PublicProposal['signatures'] = [],
	) =>
		({
			digest,
			transactionBytes,
			proposerAddress,
			multisigAddress: accountAddress,
			events,
			signatures,
		}) as PublicProposal;

	const voteBy = async (
		signer: Keypair,
		bytes = transactionBytes,
	) => ({
		proposalId: 1,
		publicKey: signer.getPublicKey().toSuiPublicKey(),
		signature: (
			await signer.signTransaction(fromBase64(bytes))
		).signature,
	});

	test('verifies a confirmed external proposer', async () => {
		const { event: created } = await signCreated(outsider);
		const proposerEvent = await signProposerChange(
			member,
			'proposer.added',
			expiry,
			outsider.toSuiAddress(),
		);
		const status = await verifyProposalProposer(
			proposalOf(outsider.toSuiAddress(), {
				created,
				proposer: proposerEvent,
			}),
			{ members },
		);
		expect(status).toBe('verified');
	});

	test('is unverified for an external proposal with no creation event', async () => {
		const proposerEvent = await signProposerChange(
			member,
			'proposer.added',
			expiry,
			outsider.toSuiAddress(),
		);
		const status = await verifyProposalProposer(
			proposalOf(outsider.toSuiAddress(), {
				created: null,
				proposer: proposerEvent,
			}),
			{ members },
		);
		expect(status).toBe('unverified');
	});

	test('verifies a member by their own vote', async () => {
		const status = await verifyProposalProposer(
			proposalOf(
				member.toSuiAddress(),
				{ created: null, proposer: null },
				[await voteBy(member)],
			),
			{ members },
		);
		expect(status).toBe('verified');
	});

	test('is unverified for a member whose own signature isn’t on the proposal', async () => {
		const status = await verifyProposalProposer(
			proposalOf(
				member.toSuiAddress(),
				{ created: null, proposer: null },
				[await voteBy(otherMember)],
			),
			{ members },
		);
		expect(status).toBe('unverified');
	});

	test('takes the worse of the created and proposer results', async () => {
		const { event: created } = await signCreated(outsider);
		const proposerEvent = await signProposerChange(
			member,
			'proposer.removed',
			expiry,
			outsider.toSuiAddress(),
		);
		const status = await verifyProposalProposer(
			proposalOf(outsider.toSuiAddress(), {
				created,
				proposer: proposerEvent,
			}),
			{ members },
		);
		expect(status).toBe('unverified');
	});

	test('is invalid for a member whose created proof is invalid', async () => {
		const { event: created } = await signCreated(member);
		created.subject = 'AnotherDigest';
		const status = await verifyProposalProposer(
			proposalOf(
				member.toSuiAddress(),
				{ created, proposer: null },
				[await voteBy(member)],
			),
			{ members },
		);
		expect(status).toBe('invalid');
	});

	test('is invalid for a member’s vote over bytes that don’t match the proposal', async () => {
		const other = await buildTransaction(
			outsider.toSuiAddress(),
		);
		const status = await verifyProposalProposer(
			proposalOf(
				member.toSuiAddress(),
				{ created: null, proposer: null },
				[await voteBy(member, other.transactionBytes)],
			),
			{ members },
		);
		expect(status).toBe('invalid');
	});

	test('is invalid when the proposer’s key carries an unparseable signature', async () => {
		const status = await verifyProposalProposer(
			proposalOf(
				member.toSuiAddress(),
				{ created: null, proposer: null },
				[
					{
						...(await voteBy(member)),
						signature: 'not-a-signature',
					},
				],
			),
			{ members },
		);
		expect(status).toBe('invalid');
	});

	test('is invalid when the proposer’s key carries another key’s signature', async () => {
		const status = await verifyProposalProposer(
			proposalOf(
				member.toSuiAddress(),
				{ created: null, proposer: null },
				[
					{
						...(await voteBy(otherMember)),
						publicKey: member
							.getPublicKey()
							.toSuiPublicKey(),
					},
				],
			),
			{ members },
		);
		expect(status).toBe('invalid');
	});

	test('skips a malformed signature before a member’s vote', async () => {
		const status = await verifyProposalProposer(
			proposalOf(
				member.toSuiAddress(),
				{ created: null, proposer: null },
				[
					null,
					{ proposalId: 1, publicKey: '', signature: 42 },
					await voteBy(member),
				] as unknown as PublicProposal['signatures'],
			),
			{ members },
		);
		expect(status).toBe('verified');
	});

	test('ignores a member’s vote when the bytes don’t bind to the proposal', async () => {
		const base = proposalOf(
			member.toSuiAddress(),
			{ created: null, proposer: null },
			[await voteBy(member)],
		);
		const other = await buildTransaction(
			outsider.toSuiAddress(),
		);
		for (const proposal of [
			{ ...base, digest: 'AnotherDigest' },
			{ ...base, transactionBytes: 'AAAA' },
			{
				...base,
				...other,
				signatures: [
					await voteBy(member, other.transactionBytes),
				],
			},
		])
			expect(
				await verifyProposalProposer(proposal, { members }),
			).toBe('unverified');
	});

	test('ignores the vote of a proposer who isn’t a member', async () => {
		const proposerEvent = await signProposerChange(
			member,
			'proposer.added',
			expiry,
			outsider.toSuiAddress(),
		);
		const status = await verifyProposalProposer(
			proposalOf(
				outsider.toSuiAddress(),
				{ created: null, proposer: proposerEvent },
				[await voteBy(outsider)],
			),
			{ members },
		);
		expect(status).toBe('unverified');
	});

	test('is invalid when the proposer’s key carries a non-string signature', async () => {
		const status = await verifyProposalProposer(
			proposalOf(
				member.toSuiAddress(),
				{ created: null, proposer: null },
				[
					{ ...(await voteBy(member)), signature: 42 },
				] as unknown as PublicProposal['signatures'],
			),
			{ members },
		);
		expect(status).toBe('invalid');
	});

	test('an invalid created proof outranks an unverified proposer', async () => {
		const { event: created } = await signCreated(outsider);
		created.subject = 'AnotherDigest';
		const proposerEvent = await signProposerChange(
			member,
			'proposer.removed',
			expiry,
			outsider.toSuiAddress(),
		);
		const status = await verifyProposalProposer(
			proposalOf(outsider.toSuiAddress(), {
				created,
				proposer: proposerEvent,
			}),
			{ members },
		);
		expect(status).toBe('invalid');
	});
});
