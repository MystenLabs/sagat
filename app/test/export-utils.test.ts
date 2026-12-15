// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	ProposalStatus,
	type MultisigWithMembers,
} from '@mysten/sagat';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { fromBase64 } from '@mysten/sui/utils';
import { publicKeyFromSuiBytes } from '@mysten/sui/verify';
import { describe, expect, test } from 'vitest';

import {
	buildMultisigCompositionExport,
	buildProposalExport,
	exportJson,
	getMultisigExportFilename,
	getProposalExportFilename,
} from '../src/lib/exportUtils';
import { type CountedProposal } from '../src/lib/proposalUtils';
import { v1Proposal } from './proposal';
import { listedSet, signerSet } from './signer-set';

const exportedAt = new Date('2026-04-28T06:30:00.000Z');

const multisig: MultisigWithMembers = {
	address: '0xmultisig',
	isVerified: false,
	threshold: 3,
	name: 'Treasury',
	totalMembers: 3,
	totalWeight: 6,
	proposers: [],
	members: [
		{
			multisigAddress: '0xmultisig',
			publicKey: 'member-c',
			weight: 3,
			isAccepted: false,
			isRejected: false,
			order: 2,
		},
		{
			multisigAddress: '0xmultisig',
			publicKey: 'member-a',
			weight: 1,
			isAccepted: true,
			isRejected: false,
			order: 0,
		},
		{
			multisigAddress: '0xmultisig',
			publicKey: 'member-b',
			weight: 2,
			isAccepted: true,
			isRejected: false,
			order: 1,
		},
	],
};

describe('export utils', () => {
	test('builds a narrow multisig composition export', () => {
		const original = {
			address: multisig.address,
			name: multisig.name,
			threshold: multisig.threshold,
			members: multisig.members,
		};
		const result = buildMultisigCompositionExport({
			network: 'mainnet',
			original,
			acting: {
				cards: [
					{
						address: '0xrecovery',
						isOriginal: false,
						pod: {
							address: '0xrecovery',
							name: 'Recovery',
						},
						set: {
							threshold: 1,
							members: [
								{
									publicKey: 'member-d',
									weight: 1,
									order: 0,
								},
							],
						},
					},
					{
						address: '0xmultisig',
						isOriginal: true,
						pod: null,
						set: original,
					},
				],
				unidentified: ['0xstranger'],
			},
		});

		const composition = {
			address: '0xmultisig',
			name: 'Treasury',
			threshold: 3,
			totalWeight: 6,
			totalMembers: 3,
			members: [
				{ publicKey: 'member-a', weight: 1, order: 0 },
				{ publicKey: 'member-b', weight: 2, order: 1 },
				{ publicKey: 'member-c', weight: 3, order: 2 },
			],
		};
		expect(result).toEqual({
			type: 'sagat.multisig-composition',
			version: 2,
			network: 'mainnet',
			multisig: { ...composition, acting: true },
			signerSets: [
				{
					address: '0xrecovery',
					name: null,
					threshold: 1,
					totalWeight: 1,
					totalMembers: 1,
					members: [
						{ publicKey: 'member-d', weight: 1, order: 0 },
					],
				},
				composition,
			],
			otherSignerSets: ['0xstranger'],
		});
	});

	test('claims no acting sets when the alias set wasn’t checked', () => {
		const result = buildMultisigCompositionExport({
			network: 'mainnet',
			original: {
				address: multisig.address,
				name: multisig.name,
				threshold: multisig.threshold,
				members: multisig.members,
			},
			acting: null,
		});

		expect(result.multisig.address).toBe('0xmultisig');
		expect(result.multisig.acting).toBeNull();
		expect(result.signerSets).toBeNull();
		expect(result.otherSignerSets).toBeNull();
	});

	test('associates proposal signatures with multisig member weights', () => {
		const proposal: CountedProposal = {
			...v1Proposal({
				digest: '0xdigest',
				ready: true,
				transactionBytes: 'transaction-bytes',
				proposerAddress: '0xproposer',
				description: 'Pay supplier',
				createdAt: '2026-10-13T08:55:00.000Z',
				network: 'testnet',
				accountAddress: '0xmultisig',
				accountName: 'Treasury',
			}),
			signatures: [
				{
					publicKey: 'member-b',
					signature: 'sig-b',
				},
				{
					publicKey: 'member-a',
					signature: 'sig-a',
				},
			],
			checkedSignerSets: [
				{
					address: '0xmultisig',
					threshold: 3,
					currentWeight: 3,
					members: [
						{ publicKey: 'member-b', weight: 2, order: 1 },
						{ publicKey: 'member-a', weight: 1, order: 0 },
						{ publicKey: 'member-c', weight: 3, order: 2 },
					],
				},
			],
		};

		const result = buildProposalExport(
			proposal,
			exportedAt,
		);

		expect(result).toMatchObject({
			type: 'sagat.proposal',
			version: 2,
			exportedAt: exportedAt.toISOString(),
			proposal: {
				digest: '0xdigest',
				network: 'testnet',
				multisigAddress: '0xmultisig',
				status: ProposalStatus.PENDING,
				statusLabel: 'PENDING',
				transactionBytes: 'transaction-bytes',
				proposerAddress: '0xproposer',
				description: 'Pay supplier',
				createdAt: '2026-10-13T08:55:00.000Z',
				currentWeight: 3,
				threshold: 3,
				signatures: [
					{
						publicKey: 'member-a',
						signature: 'sig-a',
						weight: 1,
						order: 0,
					},
					{
						publicKey: 'member-b',
						signature: 'sig-b',
						weight: 2,
						order: 1,
					},
				],
			},
		});
		expect(result.multisig?.address).toBe('0xmultisig');
		expect(result.multisig?.name).toBe('Treasury');
		expect(result.multisig?.members).toEqual([
			{ publicKey: 'member-a', weight: 1, order: 0 },
			{ publicKey: 'member-b', weight: 2, order: 1 },
			{ publicKey: 'member-c', weight: 3, order: 2 },
		]);
	});

	test('names and addresses the composition after the signer set it lists, and has none without a checked set', () => {
		const added = signerSet(
			[new Ed25519Keypair(), new Ed25519Keypair()],
			2,
		);
		const proposal = (
			checkedSignerSets: CountedProposal['checkedSignerSets'],
		): CountedProposal => ({
			...v1Proposal({
				accountAddress: '0x1',
				accountName: 'Treasury',
			}),
			checkedSignerSets,
		});

		const { proposal: exported, multisig: composition } =
			buildProposalExport(proposal([listedSet(added)]));
		expect(exported.multisigAddress).toBe('0x1');
		expect(composition?.address).toBe(added.address);
		expect(composition?.name).toBeNull();
		expect(
			MultiSigPublicKey.fromPublicKeys({
				threshold: composition!.threshold,
				publicKeys: composition!.members.map(
					({ publicKey, weight }) => ({
						publicKey: publicKeyFromSuiBytes(publicKey),
						weight,
					}),
				),
			}).toSuiAddress(),
		).toBe(added.address);

		const unchecked = buildProposalExport(proposal([]));
		expect(unchecked.multisig).toBeNull();
		expect(unchecked.proposal.currentWeight).toBeNull();
		expect(unchecked.proposal.threshold).toBeNull();
	});

	test('sanitizes export filenames', () => {
		expect(getMultisigExportFilename('0xabc/def')).toBe(
			'sagat-multisig-0xabc_def.json',
		);
		expect(getProposalExportFilename('abc:def')).toBe(
			'sagat-proposal-abc_def.json',
		);
	});
});

// Keys from fixed seeds, so the files change only with the format.
const key = (seed: number) =>
	Ed25519Keypair.fromSecretKey(
		new Uint8Array(32).fill(seed),
	);
const [alice, bob, carol, dave] = [1, 2, 3, 4].map(key);

const treasury = {
	...signerSet([alice, bob, carol], 2),
	name: 'Treasury',
};
const rotated = signerSet([alice, bob, dave], 2);

// The exact files users download; update with `npx vitest run -u` from app/, and review the diff.
const exportFile = (name: string) =>
	`./snapshots/${name}.json`;

describe('export files', () => {
	test('setup of a pod that was never rotated', async () => {
		const result = buildMultisigCompositionExport({
			network: 'mainnet',
			original: treasury,
			acting: {
				cards: [
					{
						address: treasury.address,
						isOriginal: true,
						set: treasury,
					},
				],
				unidentified: [],
			},
		});

		await expect(exportJson(result)).toMatchFileSnapshot(
			exportFile('setup'),
		);
	});

	test('setup of a rotated pod', async () => {
		const result = buildMultisigCompositionExport({
			network: 'mainnet',
			original: treasury,
			acting: {
				cards: [
					{
						address: rotated.address,
						isOriginal: false,
						set: rotated,
					},
				],
				unidentified: [key(5).toSuiAddress()],
			},
		});

		await expect(exportJson(result)).toMatchFileSnapshot(
			exportFile('setup-rotated'),
		);
	});

	test('setup before the alias set was checked', async () => {
		const result = buildMultisigCompositionExport({
			network: 'mainnet',
			original: treasury,
			acting: null,
		});

		await expect(exportJson(result)).toMatchFileSnapshot(
			exportFile('setup-unchecked'),
		);
	});

	test('proposal', async () => {
		// A gas transfer from the pod, fixed so no SDK change moves it.
		const transactionBytes =
			'AAABACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwEBAQABAADIm+PamabQSzLx0YSQIQBGQSQR0YWkgX1iu0nWDz1NnQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgEAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAyJvj2pmm0Esy8dGEkCEARkEkEdGFpIF9YrtJ1g89TZ3oAwAAAAAAAICWmAAAAAAAAA==';
		const sign = async (signer: Ed25519Keypair) => ({
			publicKey: signer.getPublicKey().toSuiPublicKey(),
			signature: (
				await signer.signTransaction(
					fromBase64(transactionBytes),
				)
			).signature,
		});
		const proposal: CountedProposal = {
			...v1Proposal({
				digest:
					'2U2hHpwHwC1TQ1Z6mEE1eyaYojVPWePCevVVBmMejxW1',
				ready: true,
				transactionBytes,
				proposerAddress: alice.toSuiAddress(),
				description: 'Pay the auditors',
				createdAt: '2026-10-13T08:55:00.000Z',
				network: 'mainnet',
				accountAddress: treasury.address,
				accountName: treasury.name,
			}),
			signatures: [await sign(bob), await sign(alice)],
			checkedSignerSets: [
				{ ...treasury, currentWeight: 2 },
			],
		};

		await expect(
			exportJson(buildProposalExport(proposal, exportedAt)),
		).toMatchFileSnapshot(exportFile('proposal'));
	});
});
