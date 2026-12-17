// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { type Composition } from '@mysten/sagat';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MultiSigPublicKey } from '@mysten/sui/multisig';
import { formatAddress } from '@mysten/sui/utils';
import { publicKeyFromSuiBytes } from '@mysten/sui/verify';
import { describe, expect, it } from 'vitest';

import { content } from '../src/content';
import { type AliasRead } from '../src/lib/alias-set';
import { signerChangeIn } from '../src/lib/change-signers';
import {
	activityRows,
	approvalRows,
	approvalsNote,
	approvalsSignerSets,
	approvalsStatus,
	cancelVariant,
	changeHold,
	foldedSignerSetsLine,
	heldAfterSigning,
	newSignerKey,
	newSignerSet,
	shownChange,
	shownStatus,
	wouldReachThreshold,
	type ApprovalsNoteInput,
	type Labels,
} from '../src/lib/proposal-page';
import {
	countSignerSets,
	type CountedProposal,
	type ProposalStatusKey,
} from '../src/lib/proposalUtils';
import { v1Proposal } from './proposal';
import { listedSet } from './signer-set';
import { digestOf, signerChange } from './transactions';

function signer(label: string, weight: number) {
	const keypair = new Ed25519Keypair();
	return {
		label,
		weight,
		publicKey: keypair.getPublicKey().toSuiPublicKey(),
		address: keypair.getPublicKey().toSuiAddress(),
	};
}

const maya = signer('Maya', 1);
const daniel = signer('Daniel', 1);
const alice = signer('Alice', 2);
const SIGNERS = [maya, daniel, alice];
const labels: Labels = new Map(
	SIGNERS.map((s) => [s.address, s.label]),
);
const CREATED_AT = '2026-10-13T08:55:00.000Z';
const STATUS = content.proposal.approvals.status;
const NOTES = content.proposal.approvals.notes;
const REVIEW = content.changeSigners.review;
const CHANGE = content.changeSigners.change;

// The signers as a set's members, at their weights, in this order.
const members = (signers: (typeof maya)[]) =>
	signers.map((s, order) => ({
		publicKey: s.publicKey,
		weight: s.weight,
		order,
	}));

// A pending proposal for a 2-of-4 account that Daniel proposed and
// signed, counted against its one signer set; `signedBy` replaces its
// signatures and its signers.
function proposal({
	threshold = 2,
	signedBy = [daniel],
	proposer = daniel.address,
}: {
	threshold?: number;
	signedBy?: (typeof maya)[];
	proposer?: string;
} = {}): CountedProposal {
	const signatures = signedBy.map((s) => ({
		publicKey: s.publicKey,
		signature: 'sig',
	}));
	const signers = signedBy.map((s) => ({
		address: s.address,
		publicKey: s.publicKey,
	}));
	const set = { threshold, members: members(SIGNERS) };
	return {
		...v1Proposal({
			accountName: 'Treasury',
			proposerAddress: proposer,
			description: 'Fund payroll',
			createdAt: CREATED_AT,
			signatures,
			signedBy: signers,
			signerSets: [listedSet({ ...set, address: '0x1' })],
		}),
		checkedSignerSets: countSignerSets(
			{ signedBy: signers, accountAddress: '0x1' },
			[{ set, address: '0x1' }],
			null,
		),
	};
}

describe('wouldReachThreshold', () => {
	it('is true only when the viewer’s weight covers what is missing', () => {
		expect(
			wouldReachThreshold(proposal(), maya.publicKey),
		).toBe(true);
		expect(
			wouldReachThreshold(
				proposal({ threshold: 3 }),
				maya.publicKey,
			),
		).toBe(false);
	});
});

describe('approvalRows', () => {
	it('marks the members who did not sign as not needed once the threshold is reached', () => {
		const signed = proposal({ signedBy: [daniel, maya] });
		const rows = approvalRows(
			signed.checkedSignerSets[0],
			signed,
			'ready',
			labels,
			maya.publicKey,
		);
		expect(
			rows.map((row) => [row.label, row.state, row.isYou]),
		).toEqual([
			['Maya', 'signed', true],
			['Daniel', 'signed', false],
			['Alice', 'not-needed', false],
		]);
		// A member the signer change warning names stays not signed.
		const byAlice = proposal({ signedBy: [alice] });
		expect(
			approvalRows(
				byAlice.checkedSignerSets[0],
				byAlice,
				'ready',
				labels,
				maya.publicKey,
				[maya.publicKey],
			).map((row) => row.state),
		).toEqual(['not-signed', 'not-needed', 'signed']);
	});
});

// The proposal counted against each [address, threshold, signers] set, for `viewer` when given.
function counted(
	signedBy: (typeof maya)[],
	sets: [string, number, (typeof maya)[]][],
	viewer: string | null = null,
): CountedProposal {
	const counting = proposal({ signedBy });
	counting.checkedSignerSets = countSignerSets(
		counting,
		sets.map(([address, threshold, signers]) => ({
			address,
			set: { threshold, members: members(signers) },
		})),
		viewer,
	);
	return counting;
}

describe('approvalsSignerSets', () => {
	it('counts each set on its own and shows a shared key’s signature in both', () => {
		const sets = approvalsSignerSets(
			counted(
				[maya],
				[
					['0x1', 3, SIGNERS],
					['0x2', 2, [maya, daniel]],
				],
			),
			'pending',
			labels,
			maya.publicKey,
			[],
		);
		expect(
			sets.map((set) => [
				set.address,
				set.currentWeight,
				set.threshold,
				set.line,
				set.rows.map((row) => row.signed),
			]),
		).toEqual([
			['0x1', 1, 3, STATUS.needs(2), [true, false, false]],
			['0x2', 1, 2, STATUS.needs(1), [true, false]],
		]);
	});
});

describe('foldedSignerSetsLine', () => {
	it('says a folded set reached its threshold, or while pending what the closest folded set needs when it is closer than the main set', () => {
		const erin = signer('Erin', 1);
		// Maya's pod's own set, signed by Daniel, keeps the card open; Daniel and Erin's 2-of-2 is folded.
		const line = (
			signedBy: (typeof maya)[],
			status: 'pending' | 'ready',
			ownThreshold = 3,
		) =>
			foldedSignerSetsLine(
				approvalsSignerSets(
					counted(signedBy, [
						['0x1', ownThreshold, SIGNERS],
						['0x2', 2, [daniel, erin]],
					]),
					status,
					labels,
					maya.publicKey,
					[],
				),
				status,
			);

		expect(line([daniel, erin], 'ready')).toBe(
			STATUS.reached,
		);
		expect(line([daniel], 'pending')).toBe(STATUS.needs(1));
		expect(line([daniel], 'pending', 2)).toBeNull();
	});
});

describe('cancelVariant', () => {
	it('is alone when nobody but the viewer signed', () => {
		expect(
			cancelVariant(
				proposal({ signedBy: [maya] }),
				maya.publicKey,
			),
		).toBe('alone');
		expect(cancelVariant(proposal(), maya.publicKey)).toBe(
			'others',
		);
	});
});

const setOf = (
	threshold: number,
	signers = SIGNERS,
): Composition => ({
	threshold,
	members: signers.map((s) => ({
		publicKey: s.publicKey,
		weight: s.weight,
	})),
});
// The pod's set, weighing 4, at threshold 2.
const oldSet = setOf(2);
const pod = MultiSigPublicKey.fromPublicKeys({
	threshold: oldSet.threshold,
	publicKeys: oldSet.members.map((m) => ({
		publicKey: publicKeyFromSuiBytes(m.publicKey),
		weight: m.weight,
	})),
}).toSuiAddress();
// The bytes of a change from the pod's set to `newSet`.
const changeTo = async (newSet: Composition) =>
	(await signerChange(oldSet, newSet)).bytes;

describe('newSignerKey', () => {
	it('is the key a checked change adds, and none for a signer who stays or a stranger', async () => {
		const newKey = signer('New', 2);
		const change = signerChangeIn(
			await changeTo(setOf(3, [maya, daniel, newKey])),
			[pod],
		);

		expect(newSignerKey(change, newKey.address)).toBe(
			newKey.publicKey,
		);
		expect(newSignerKey(change, maya.address)).toBeNull();
		expect(
			newSignerKey(change, signer('Other', 1).address),
		).toBeNull();
	});
});

describe('newSignerSet', () => {
	it('counts the new set’s members who signed by the new weights against the new threshold', async () => {
		// Alice leaves for a new key of weight 2, at 3 of 4.
		const newKey = signer('New', 2);
		const change = signerChangeIn(
			await changeTo(setOf(3, [maya, daniel, newKey])),
			[pod],
		)!;
		// Alice signed too, but the new set doesn't hold her.
		const set = newSignerSet(
			change,
			proposal({ signedBy: [alice, maya, newKey] }),
			'ready',
			labels,
			null,
		);

		expect(set).toMatchObject({
			currentWeight: 3,
			threshold: 3,
			line: STATUS.reached,
		});
		expect(
			set.rows.map((row) => [row.publicKey, row.signed]),
		).toEqual([
			[maya.publicKey, true],
			[daniel.publicKey, false],
			[newKey.publicKey, true],
		]);
		expect(
			newSignerSet(
				change,
				proposal({ signedBy: [alice, maya] }),
				'ready',
				labels,
				null,
			).line,
		).toBe(STATUS.needs(2));
		// Once executed: who signed, with no line and nobody "not needed".
		const executed = newSignerSet(
			change,
			proposal({ signedBy: [alice, maya] }),
			'executed',
			labels,
			null,
		);
		expect(executed.line).toBeNull();
		expect(executed.rows.map((row) => row.state)).toEqual([
			'signed',
			'not-signed',
			'not-signed',
		]);
	});
});

describe('shownChange', () => {
	it('shows an open change checked against the alias set under Changes with its open-only lines, and one no longer open from its note under what it did or would have done', async () => {
		const newKey = signer('New', 1);
		const transactionBytes = await changeTo(
			setOf(2, [maya, daniel, alice, newKey]),
		);
		const shown = (
			status: ProposalStatusKey,
			aliases: string[],
		) =>
			shownChange(
				{
					...proposal({ signedBy: [maya] }),
					transactionBytes,
				},
				status,
				{ kind: 'read', aliases },
				labels,
				{ pod, digest: digestOf(transactionBytes) },
			);
		const lines = [
			CHANGE.add(formatAddress(newKey.address), 1),
		];

		expect(shown('pending', [pod])).toMatchObject({
			heading: REVIEW.changes,
			invited: [formatAddress(newKey.address)],
			carryOver: true,
		});
		expect(
			shown('pending', [pod])?.list?.map((d) => d.text),
		).toEqual(lines);
		// Open, it must check against the alias set read now.
		expect(shown('pending', [maya.address])).toBeNull();
		// No longer open, the note's own change, though the alias set moved on.
		const executed = shown('executed', [maya.address]);
		expect(executed).toMatchObject({
			heading: REVIEW.did,
			invited: [],
			carryOver: false,
		});
		expect(executed?.list?.map((d) => d.text)).toEqual(
			lines,
		);
		expect(shown('cancelled', [pod])?.heading).toBe(
			REVIEW.wouldHave,
		);
	});

	it('invites an added key that hasn’t signed only when the change can execute without its signature', async () => {
		const invited = async (
			before: (typeof maya)[],
			after: (typeof maya)[],
		) => {
			const { pod, bytes } = await signerChange(
				setOf(2, before),
				setOf(2, after),
			);
			return shownChange(
				{
					...proposal({ signedBy: [before[0]] }),
					transactionBytes: bytes,
				},
				'pending',
				{ kind: 'read', aliases: [pod] },
				labels,
				{ pod, digest: digestOf(bytes) },
			)?.invited;
		};
		const [one, two, three, added] = [1, 2, 3, 4].map((n) =>
			signer(`Signer ${n}`, 1),
		);
		// 2 of 2, replacing one signer: the new key must sign.
		expect(await invited([one, two], [one, added])).toEqual(
			[],
		);
		// 2 of 3 adding one: the threshold doesn't need it.
		expect(
			await invited(
				[one, two, three],
				[one, two, three, added],
			),
		).toEqual([formatAddress(added.address)]);
	});
});

describe('changeHold', () => {
	const COPY = content.proposal.approvals.signerChange;
	const hold = (
		transactionBytes: string,
		signedBy: (typeof maya)[],
		aliases: AliasRead | undefined = {
			kind: 'read',
			aliases: [pod],
		},
	) =>
		changeHold(
			{ ...proposal({ signedBy }), transactionBytes },
			'ready',
			aliases,
			labels,
		);

	it('names who hasn’t signed, from the checked change or the bytes’ own note until a read lands, until the new set signs for its threshold, with no status line or note meanwhile', async () => {
		// The threshold rises from 2 to 4.
		const raised = await changeTo(setOf(4));
		expect(hold(raised, [alice])).toEqual({
			line: COPY.signaturesBody('Maya and Daniel', 2),
			notSigned: [maya.publicKey, daniel.publicKey],
			moved: false,
			addsKey: false,
		});
		expect(hold(raised, [alice, maya, daniel])).toBeNull();
		expect(
			hold(proposal().transactionBytes, [alice]),
		).toBeNull();

		// Alice leaves for a new key of weight 2: Maya and Daniel weigh 2 of the new 3 of 4.
		const newKey = signer('New', 2);
		const transactionBytes = await changeTo(
			setOf(3, [maya, daniel, newKey]),
		);
		const waiting = {
			line: COPY.body(formatAddress(newKey.address), 1),
			notSigned: [newKey.publicKey],
			moved: false,
			addsKey: true,
		};
		expect(hold(transactionBytes, [maya, daniel])).toEqual(
			waiting,
		);
		expect(
			hold(transactionBytes, [maya, newKey]),
		).toBeNull();
		const failed = { kind: 'failed' } as const;
		expect(
			hold(transactionBytes, [maya, daniel], failed),
		).toEqual(waiting);
		expect(
			hold(transactionBytes, [maya, newKey], failed),
		).toBeNull();

		const ready = (isHeld: boolean) => ({
			status: approvalsStatus(
				'ready',
				false,
				'passed',
				isHeld,
			),
			note: approvalsNote({
				proposal: proposal({ signedBy: [maya, daniel] }),
				status: 'ready',
				labels,
				publicKey: maya.publicKey,
				viewer: 'member',
				simulation: 'passed',
				executeAfterSigning: false,
				executing: false,
				gas: null,
				held: isHeld,
			}),
		});

		expect(
			ready(
				hold(transactionBytes, [maya, daniel]) !== null,
			),
		).toEqual({
			status: null,
			note: null,
		});
		expect(
			ready(
				hold(transactionBytes, [maya, newKey]) !== null,
			),
		).toEqual({
			status: STATUS.ready,
			note: NOTES.gasPaid,
		});
	});

	it('holds from the bytes’ own note, saying the pod’s signer sets changed, when the alias set read doesn’t check the change', async () => {
		const newKey = signer('New', 2);
		const transactionBytes = await changeTo(
			setOf(3, [maya, daniel, newKey]),
		);
		// A read of another set: the pod's signer sets moved since.
		const moved = {
			kind: 'read',
			aliases: [maya.address],
		} as const;

		expect(
			hold(transactionBytes, [maya, daniel], moved),
		).toEqual({
			line: COPY.moved,
			notSigned: [newKey.publicKey],
			moved: true,
			addsKey: true,
		});
		expect(
			hold(transactionBytes, [maya, newKey], moved),
		).toBeNull();
		expect(hold(transactionBytes, [maya, daniel])).toEqual({
			line: COPY.body(formatAddress(newKey.address), 1),
			notSigned: [newKey.publicKey],
			moved: false,
			addsKey: true,
		});
	});

	it('waits for signatures, not new signers, when the change adds no key', async () => {
		// Alice leaves, at 2 of 2: Maya and Daniel stay.
		const removal = hold(
			await changeTo(setOf(2, [maya, daniel])),
			[alice],
		);
		expect(removal?.line).toBe(
			COPY.signaturesBody('Maya and Daniel', 2),
		);
		expect(shownStatus('ready', removal)).toBe(
			'waitingForSignatures',
		);
		// Alice leaves for a new key: it waits for new signers.
		const added = hold(
			await changeTo(
				setOf(3, [maya, daniel, signer('New', 2)]),
			),
			[maya, daniel],
		);
		expect(shownStatus('ready', added)).toBe('waiting');
	});
});

describe('shownStatus', () => {
	it('says waiting for a ready signer change while it is held, then ready, and never for a proposal that is no signer change', async () => {
		// Alice leaves for a new key of weight 2, at 3 of 4.
		const newKey = signer('New', 2);
		const transactionBytes = await changeTo(
			setOf(3, [maya, daniel, newKey]),
		);
		const shown = (
			signedBy: (typeof maya)[],
			bytes = transactionBytes,
		) =>
			shownStatus(
				'ready',
				changeHold(
					{
						...proposal({ signedBy }),
						transactionBytes: bytes,
					},
					'ready',
					{ kind: 'failed' },
					labels,
				),
			);

		expect(shown([maya, daniel])).toBe('waiting');
		expect(shown([maya, newKey])).toBe('ready');
		expect(
			shown([maya, daniel], proposal().transactionBytes),
		).toBe('ready');
		// A held change still pending reads pending.
		const pending = changeHold(
			{
				...proposal({ signedBy: [maya] }),
				transactionBytes,
			},
			'pending',
			{ kind: 'failed' },
			labels,
		);
		expect(pending).not.toBeNull();
		expect(shownStatus('pending', pending)).toBe('pending');
	});
});

describe('activityRows', () => {
	it('says the proposer signed, unless they are an outside proposer', () => {
		const signing = activityRows({
			proposal: proposal({ signedBy: [daniel, maya] }),
			status: 'ready',
			labels,
			currentAddress: maya.address,
		});
		expect(
			signing.map((row) => [row.text, row.tone]),
		).toEqual([
			['Proposed and signed by Daniel', 'past'],
			['Signed by Maya (you)', 'past'],
			['Threshold reached', 'latest'],
		]);
		expect(signing[0].at).toBe(CREATED_AT);

		const outsider = new Ed25519Keypair()
			.getPublicKey()
			.toSuiAddress();
		const external = activityRows({
			proposal: proposal({ proposer: outsider }),
			status: 'pending',
			labels,
			currentAddress: maya.address,
		});
		expect(external.map((row) => row.text)).toEqual([
			`Proposed by ${formatAddress(outsider)} (external)`,
			'Signed by Daniel',
		]);
	});

	it('times the threshold by the signature that met it, after one with no time', () => {
		const erin = signer('Erin', 1);
		const bob = signer('Bob', 1);
		const signers = [daniel, maya, erin, bob];
		const signed = counted(signers, [['0x1', 3, signers]]);
		const T1 = '2026-10-13T09:10:00.000Z';
		const T2 = '2026-10-13T09:20:00.000Z';
		const times = [CREATED_AT, null, T1, T2];
		signed.signatures = signed.signatures.map((sig, i) => ({
			...sig,
			signedAt: times[i],
		}));
		const rows = activityRows({
			proposal: signed,
			status: 'ready',
			labels: new Map([
				...labels,
				[erin.address, erin.label],
				[bob.address, bob.label],
			]),
			currentAddress: null,
		});
		expect(rows.map((row) => [row.text, row.at])).toEqual([
			['Proposed and signed by Daniel', CREATED_AT],
			['Signed by Maya', null],
			['Signed by Erin', T1],
			['Threshold reached', T1],
			['Signed by Bob', T2],
		]);
	});

	it('times the threshold at creation when the proposer’s signature meets it', () => {
		const signed = counted(
			[daniel, maya],
			[['0x1', 1, [daniel, maya]]],
		);
		const T1 = '2026-10-13T09:10:00.000Z';
		const times = [CREATED_AT, T1];
		signed.signatures = signed.signatures.map((sig, i) => ({
			...sig,
			signedAt: times[i],
		}));
		const rows = activityRows({
			proposal: signed,
			status: 'ready',
			labels,
			currentAddress: null,
		});
		expect(rows.map((row) => [row.text, row.at])).toEqual([
			['Proposed and signed by Daniel', CREATED_AT],
			['Threshold reached', CREATED_AT],
			['Signed by Maya', T1],
		]);
	});

	it('shows a proposer who signed after creating it as a signer', () => {
		const signed = counted(
			[daniel],
			[['0x1', 2, [daniel, maya]]],
		);
		const T1 = '2026-10-13T09:10:00.000Z';
		signed.signatures = signed.signatures.map((sig) => ({
			...sig,
			signedAt: T1,
		}));
		const rows = activityRows({
			proposal: signed,
			status: 'pending',
			labels,
			currentAddress: null,
		});
		expect(rows.map((row) => [row.text, row.at])).toEqual([
			['Proposed by Daniel', CREATED_AT],
			['Signed by Daniel', T1],
		]);
	});
});

describe('approvalsNote', () => {
	const base: Omit<ApprovalsNoteInput, 'proposal'> = {
		status: 'pending',
		labels,
		publicKey: maya.publicKey,
		viewer: 'member',
		simulation: 'passed',
		executeAfterSigning: true,
		executing: false,
		gas: null,
	};

	it('once the viewer signed, names who can still approve it alone, else the weight missing', () => {
		expect(
			approvalsNote({
				...base,
				proposal: proposal({
					threshold: 3,
					signedBy: [maya, daniel],
				}),
			}),
		).toBe('You signed. Alice can approve it.');
		expect(
			approvalsNote({
				...base,
				proposal: proposal({
					threshold: 2,
					signedBy: [maya],
				}),
			}),
		).toBe(
			'You signed. Any one of Daniel or Alice can approve it.',
		);
		expect(
			approvalsNote({
				...base,
				proposal: proposal({
					threshold: 4,
					signedBy: [maya],
				}),
			}),
		).toBe(
			'You signed. Needs 3 more weight from the other signers.',
		);
	});

	it('no longer asks to cancel a proposal the API closed as expired', () => {
		expect(
			approvalsNote({
				...base,
				status: 'expired',
				proposal: { ...proposal(), status: 'EXPIRED' },
			}),
		).toBe('Expired, so it can’t be signed or executed.');
	});

	it('names nobody once the viewer signed a held signer change', () => {
		expect(
			approvalsNote({
				...base,
				proposal: proposal({
					threshold: 3,
					signedBy: [maya, daniel],
				}),
				held: true,
			}),
		).toBeNull();
	});

	it('says the viewer’s signature reaches the threshold only when it also releases a held signer change', async () => {
		// The threshold rises from 2 to 3; Daniel signed.
		const pending = {
			...proposal(),
			transactionBytes: await changeTo(setOf(3)),
		};
		const note = (viewer: typeof maya) =>
			approvalsNote({
				...base,
				proposal: pending,
				publicKey: viewer.publicKey,
				held: true,
				heldAfterYours: heldAfterSigning(
					pending,
					'pending',
					{ kind: 'read', aliases: [pod] },
					viewer.publicKey,
				),
			});
		// Maya reaches the old 2 but leaves the new 3 unmet.
		expect(note(maya)).toBeNull();
		expect(note(alice)).toBe(NOTES.reachesThresholdGas);
	});

	it('names the one signer left in each signer set who is enough alone', () => {
		const bob = signer('Bob', 1);
		const pending = counted(
			[maya, daniel],
			[
				['0x1', 3, SIGNERS],
				['0x2', 2, [maya, bob]],
			],
		);
		expect(
			approvalsNote({
				...base,
				labels: new Map([
					...labels,
					[bob.address, bob.label],
				]),
				proposal: pending,
			}),
		).toBe(
			'You signed. Any one of Alice or Bob can approve it.',
		);
	});

	it('stops naming who can approve it past three signers', () => {
		const pending = proposal({
			threshold: 2,
			signedBy: [maya],
		});
		const extra = [1, 2].map((i) =>
			signer(`Extra ${i}`, 1),
		);
		pending.checkedSignerSets[0].members.push(
			...extra.map((s, i) => ({
				publicKey: s.publicKey,
				weight: s.weight,
				order: SIGNERS.length + i,
			})),
		);
		expect(
			approvalsNote({ ...base, proposal: pending }),
		).toBe('You signed. Any other signer can approve it.');
	});

	it('counts the set the status line counts: the pod’s own holding the viewer, though another holding them sorts first', () => {
		const pending = counted(
			[],
			[
				['0x0', 3, SIGNERS],
				['0x1', 2, SIGNERS],
			],
			maya.address,
		);
		const [main] = approvalsSignerSets(
			pending,
			'pending',
			labels,
			maya.publicKey,
			[],
		);
		expect(main.line).toBe(STATUS.needs(2));
		expect(
			approvalsNote({ ...base, proposal: pending }),
		).toBe(NOTES.needsAfterYours(1));
	});

	it('asks an unsigned member to check the wallet when the dry run couldn’t run', () => {
		expect(
			approvalsNote({
				...base,
				proposal: proposal(),
				simulation: 'unknown',
			}),
		).toBe(
			'The transaction couldn’t be simulated. Check it in your wallet before you sign.',
		);
	});
});
