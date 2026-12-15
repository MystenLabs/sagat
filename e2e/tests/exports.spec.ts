// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { readFile } from 'node:fs/promises';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { MIST_PER_SUI } from '@mysten/sui/utils';
import { publicKeyFromSuiBytes } from '@mysten/sui/verify';
import { type Locator } from '@playwright/test';

import { randomAddress } from '../support/chain';
import { ageAliasState } from '../support/db';
import { expect, test } from '../support/fixtures';
import {
	acceptAccountInvite,
	addPodAsAlias,
	bothSign,
	proposeTransfer,
	setupMultisig,
	signProposal,
} from '../support/scenarios';

// The parts of a proposal export (built in the app, see
// app/src/lib/exportUtils.ts) needed to execute it.
type ProposalExport = {
	type: string;
	proposal: {
		digest: string;
		transactionBytes: string;
		signatures: { signature: string }[];
	};
	multisig: {
		threshold: number;
		members: {
			publicKey: string;
			weight: number;
			order: number;
		}[];
	};
};

// A signer set in a setup export (app/src/lib/exportUtils.ts).
type ExportedSignerSet = {
	address: string;
	threshold: number;
	members: {
		publicKey: string;
		weight: number;
		order: number;
	}[];
};

type SetupExport = {
	type: string;
	multisig: ExportedSignerSet & { acting: boolean | null };
	signerSets: ExportedSignerSet[] | null;
};

// Unit tests cover the export's fields; this checks the file actually works.
test('a proposal export is enough to execute it without the app', async ({
	createActor,
	createIdentity,
	chain,
}) => {
	const alice = await createActor('alice');
	const bob = createIdentity('bob');
	const multisig = await setupMultisig({
		creator: alice,
		members: [bob],
		threshold: 2,
	});
	await chain.fund(multisig.address);
	const recipient = randomAddress();
	const proposal = await proposeTransfer(chain, bob, {
		multisigAddress: multisig.address,
		recipient,
		amount: MIST_PER_SUI,
	});
	await signProposal(alice, proposal);

	await alice.signIn();
	await alice.openProposalsTab('ready');
	// Download is in the row's menu, which opens over the page.
	await alice
		.proposalRow(proposal.digest)
		.getByTestId('proposal-actions')
		.click();
	const exported = await downloadJson<ProposalExport>(
		alice.page.getByTestId('export-proposal-button'),
	);
	// The menu's items are not the row: the list stays.
	await expect(
		alice.proposalRow(proposal.digest),
	).toBeVisible();
	expect(exported.type).toBe('sagat.proposal');
	expect(exported.proposal.digest).toBe(proposal.digest);

	// Everything below comes from the file alone.
	const multisigKey = signerSetKey(exported.multisig);
	expect(multisigKey.toSuiAddress()).toBe(multisig.address);
	await chain.execute(
		exported.proposal.transactionBytes,
		multisigKey.combinePartialSignatures(
			exported.proposal.signatures.map((s) => s.signature),
		),
	);
	expect(await chain.balance(recipient)).toBe(MIST_PER_SUI);
});

test('a setup export after a rotation holds the original set and the set that acts', async ({
	createActor,
	createIdentity,
	chain,
}) => {
	const alice = createIdentity('alice');
	const bob = createIdentity('bob');
	const carol = await createActor('carol');
	const multisig = await setupMultisig({
		creator: alice,
		members: [bob],
		threshold: 2,
	});
	await chain.fund(multisig.address);
	// Carol's and Dave's pod replaces the pod's own address in its alias set.
	const added = await addPodAsAlias(
		chain,
		bothSign(alice, bob),
		{
			creator: carol,
			member: createIdentity('dave'),
			accepting: [],
			replace: true,
		},
	);
	await ageAliasState(multisig.address);
	await acceptAccountInvite(carol, multisig.address);

	await carol.signIn();
	const { page } = carol;
	await page.goto(`/multisig/${multisig.address}/signers`);
	// The card of the acting set shows once the alias set was checked.
	await expect(
		page.locator(
			`[data-testid="signers-card"][data-signer-set="${added.address}"]`,
		),
	).toBeVisible();
	const exported = await downloadJson<SetupExport>(
		page.getByTestId('setup-download'),
	);

	// Everything below comes from the file alone.
	expect(exported.type).toBe('sagat.multisig-composition');
	expect(
		signerSetKey(exported.multisig).toSuiAddress(),
	).toBe(multisig.address);
	expect(exported.multisig.acting).toBe(false);
	expect(exported.signerSets).toHaveLength(1);
	const [acting] = exported.signerSets!;
	expect(signerSetKey(acting).toSuiAddress()).toBe(
		acting.address,
	);
	expect(acting.address).toBe(added.address);
});

// The multisig key a set's members and threshold make up.
function signerSetKey({
	threshold,
	members,
}: Pick<ExportedSignerSet, 'threshold' | 'members'>) {
	return MultiSigPublicKey.fromPublicKeys({
		threshold,
		publicKeys: [...members]
			.sort((a, b) => a.order - b.order)
			.map(({ publicKey, weight }) => ({
				publicKey: publicKeyFromSuiBytes(publicKey),
				weight,
			})),
	});
}

// Clicks `button` and parses the JSON file it downloads.
async function downloadJson<T>(button: Locator) {
	const [download] = await Promise.all([
		button.page().waitForEvent('download'),
		button.click(),
	]);
	return JSON.parse(
		await readFile(await download.path(), 'utf8'),
	) as T;
}
