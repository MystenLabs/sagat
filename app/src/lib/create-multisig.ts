// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// The rules of the create-multisig wizard, kept free of React so the
// limits are in one place: which signer rows are complete, what blocks
// Continue, which warnings show, and the address preview.
import {
	formatAddress,
	isValidSuiAddress,
	normalizeSuiAddress,
} from '@mysten/sui/utils';

import { content } from '../content';
import { CONFIG, VALIDATION } from './constants';
import {
	computeMultisigAddress,
	validatePublicKey,
} from './sui-utils';
import { sumWeight } from './threshold';
import { publicKeyScheme } from './wallet';
import {
	weightBarLayout,
	type WeightBarLayout,
} from './weight-bar';

/** The wizard's messages. */
const COPY = content.createMultisig;

/** A row in the signers table, as the creator typed it. */
export interface SignerDraft {
	id: string;
	/** The per-key label sent to the API. Optional. */
	label: string;
	/** A public key, or a 0x address to look the key up from. */
	key: string;
	weight: number;
	/** The connected wallet: read-only key, can't be removed. */
	isCreator?: boolean;
}

/** An address whose public key couldn't be found. */
export type FailedLookup =
	| { kind: 'missing' }
	| { kind: 'error'; message: string }
	/** No source answered (offline, 5xx); pasting it again retries. */
	| { kind: 'unreachable' };

export type SignerStatus =
	/** Nothing typed yet: no status line. */
	| { kind: 'blank' }
	| { kind: 'valid'; address: string }
	| { kind: 'looking-up' }
	/** An address with no key on record: a warning, not an error. */
	| { kind: 'no-key'; message: string }
	| { kind: 'error'; message: string };

export interface SignerCheck {
	status: SignerStatus;
	labelLength: number;
	labelTooLong: boolean;
	/** Holds a control or format character the API refuses. */
	labelInvalid: boolean;
	/** Counts towards the signers and the total weight. */
	complete: boolean;
}

/** A full address pasted into the key field, normalized; else null. */
export function addressInput(key: string): string | null {
	const trimmed = key.trim();
	return isValidSuiAddress(trimmed)
		? normalizeSuiAddress(trimmed)
		: null;
}

/**
 * Control and format characters, which the API refuses in a key label.
 * The same rule as the API's, so a name never fails only at Create.
 */
export const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}]/u;
/** The same, minus tab, line feed and carriage return. */
export const HIDDEN_EXCEPT_LINE_BREAKS =
	/(?![\t\n\r])[\p{Cc}\p{Cf}]/u;

/** A wallet name or coin symbol: hidden characters out, trimmed. */
export function stripHiddenCharacters(value: string) {
	return value
		.replace(new RegExp(HIDDEN_CHARACTERS.source, 'gu'), '')
		.trim();
}

/** Characters as the API counts them: code points, after trimming. */
export function textLength(value: string) {
	return [...value.normalize('NFC').trim()].length;
}

export function clamp(
	value: number,
	min: number,
	max: number,
) {
	return Math.min(Math.max(value, min), max);
}

/** "a", "a and b", "a, b and c". */
export function joinList(
	items: string[],
	conjunction: 'and' | 'or',
) {
	if (items.length <= 1) return items.join('');
	const word = content.common[conjunction];
	return `${items.slice(0, -1).join(', ')} ${word} ${items[items.length - 1]}`;
}

/** What copy calls a signer: its label, "You" or "Signer N". */
export function signerName(
	signer: SignerDraft,
	index: number,
) {
	return (
		signer.label.trim() ||
		(signer.isCreator ? COPY.you : COPY.signerN(index + 1))
	);
}

export const NAME_MAX = VALIDATION.MAX_MULTISIG_NAME_LENGTH;

/** The step 1 error for a name, or null when it is fine. */
export function nameError(name: string): string | null {
	const length = textLength(name);
	if (length === 0) return COPY.nameRequired;
	if (HIDDEN_CHARACTERS.test(name.trim()))
		return COPY.labelInvalid;
	if (length > NAME_MAX)
		return COPY.nameTooLong(length, NAME_MAX);
	return null;
}

export interface SignersCheck {
	signers: SignerCheck[];
	completeCount: number;
	incompleteCount: number;
	/** Sum of the complete signers' weights. */
	totalWeight: number;
	/** Sum of the incomplete signers' weights: same rows as incompleteCount. */
	incompleteWeight: number;
	/** totalWeight plus incompleteWeight: the total the threshold row shows. */
	shownWeight: number;
	tooFewSigners: boolean;
	/** Left of the disabled Continue; null when nothing is blocking. */
	blockedMessage: string | null;
	/** The dashed address box while rows are incomplete. */
	addressMessage: string | null;
	canContinue: boolean;
	/** One of the threshold warnings; never blocks. */
	warning: string | null;
	address: string | null;
}

export function checkSigners<T extends SignerDraft>({
	signers,
	threshold,
	lookups,
	positions,
	warningName,
}: {
	signers: T[];
	threshold: number;
	/** Addresses whose lookup came back empty. */
	lookups: Record<string, FailedLookup>;
	/** Each row's number on screen, when it isn't its index + 1. */
	positions?: number[];
	/** How the threshold warning names a row, when not as on this wizard. */
	warningName?: (signer: T) => {
		name: string;
		you: boolean;
	};
}): SignersCheck {
	const at = (index: number) =>
		positions?.[index] ?? index + 1;
	const names = signers.map((s, i) =>
		signerName(s, at(i) - 1),
	);
	const statuses = signers.map((s) =>
		keyStatus(s, lookups),
	);

	// The first row with a key owns it; later rows are duplicates. The
	// creator's read-only key is theirs wherever their row sits, so a row
	// dragged above it is the duplicate.
	const firstWithKey = new Map<string, number>();
	const creator = signers.findIndex((s) => s.isCreator);
	const creatorStatus = statuses[creator];
	if (creatorStatus?.kind === 'valid')
		firstWithKey.set(creatorStatus.address, creator);

	const checks = signers.map((signer, index) => {
		const labelLength = textLength(signer.label);
		const labelTooLong =
			labelLength > CONFIG.MAX_KEY_LABEL_LENGTH;
		// The trimmed value is what gets sent, so trailing whitespace or a
		// stray BOM at the ends doesn't count.
		const labelInvalid = HIDDEN_CHARACTERS.test(
			signer.label.trim(),
		);
		const status = statuses[index];

		let finalStatus = status;
		if (status.kind === 'valid') {
			const owner = firstWithKey.get(status.address);
			if (owner === undefined)
				firstWithKey.set(status.address, index);
			else if (owner !== index) {
				// "Daniel (signer 2)", "Signer 2" when unnamed, or a sentence of
				// its own when the key is the unnamed creator's.
				const ownerName = names[owner];
				const position = COPY.signerN(at(owner));
				const owned = signers[owner];
				finalStatus = {
					kind: 'error',
					message:
						owned.isCreator && !owned.label.trim()
							? COPY.duplicateKeyYours(at(owner))
							: COPY.duplicateKey(
									ownerName === position
										? position
										: COPY.signerWithPosition(
												ownerName,
												at(owner),
											),
								),
				};
			}
		}

		return {
			status: finalStatus,
			labelLength,
			labelTooLong,
			labelInvalid,
			complete:
				finalStatus.kind === 'valid' &&
				!labelTooLong &&
				!labelInvalid,
		};
	});

	const completeCount = checks.filter(
		(c) => c.complete,
	).length;
	const incompleteCount = checks.length - completeCount;
	const totalWeight = sumWeight(
		signers.filter((_, i) => checks[i].complete),
	);
	const incompleteWeight = sumWeight(
		signers.filter((_, i) => !checks[i].complete),
	);
	const tooFewSigners = signers.length < CONFIG.MIN_MEMBERS;

	// Rows that hold Continue back, by index.
	const blocked = checks.flatMap((c, i) =>
		c.complete ? [] : [i],
	);
	let blockedMessage: string | null = null;
	let addressMessage: string | null = null;
	if (blocked.length > 0) {
		const only = checks[blocked[0]];
		if (
			blocked.length === 1 &&
			only.status.kind === 'no-key'
		) {
			blockedMessage = COPY.blockedNoKey(at(blocked[0]));
			addressMessage = COPY.addressNoKey(at(blocked[0]));
		} else {
			const which = COPY.blockedSigners(
				blocked.length,
				joinList(
					blocked.map((i) => String(at(i))),
					'and',
				),
			);
			blockedMessage = COPY.blockedFinish(which);
			addressMessage = COPY.addressFinish(which);
		}
	}

	const address =
		blocked.length === 0 && signers.length > 0
			? computeMultisigAddress(
					signers.map((s) => s.key.trim()),
					signers.map((s) => s.weight),
					threshold,
				).address
			: null;

	return {
		signers: checks,
		completeCount,
		incompleteCount,
		totalWeight,
		incompleteWeight,
		shownWeight: totalWeight + incompleteWeight,
		tooFewSigners,
		blockedMessage: tooFewSigners ? null : blockedMessage,
		addressMessage,
		canContinue:
			!tooFewSigners && blocked.length === 0 && !!address,
		warning: tooFewSigners
			? null
			: thresholdWarning({
					signers: signers.flatMap((s, i) =>
						checks[i].complete
							? [
									{
										name: names[i],
										weight: s.weight,
										you: !!s.isCreator,
										...warningName?.(s),
									},
								]
							: [],
					),
					threshold,
					totalWeight,
				}),
		address,
	};
}

function keyStatus(
	signer: SignerDraft,
	lookups: Record<string, FailedLookup>,
): SignerStatus {
	const key = signer.key.trim();
	if (!key) return { kind: 'blank' };

	const address = addressInput(key);
	if (address) {
		const failed = lookups[address];
		if (!failed) return { kind: 'looking-up' };
		if (failed.kind === 'error')
			return { kind: 'error', message: failed.message };
		if (failed.kind === 'unreachable')
			return { kind: 'error', message: COPY.lookupFailed };
		return {
			kind: 'no-key',
			message: COPY.noKey(signer.label.trim()),
		};
	}

	const parsed = validatePublicKey(key);
	if (parsed.isValid && parsed.address)
		return { kind: 'valid', address: parsed.address };
	const scheme = publicKeyScheme(key);
	return {
		kind: 'error',
		message:
			scheme === 'MultiSig'
				? content.errors.multisigAsMember
				: scheme
					? content.errors.unsupportedKeyAsMember(scheme)
					: COPY.invalidKey,
	};
}

/**
 * Warns when one signer can approve alone, or when every signer has to
 * sign. `signers` are the complete rows. `you` marks the creator, who the
 * copy addresses as "you". A sole complete signer gets its own line, which
 * only shows beside an unfinished row (one row in all is `tooFewSigners`).
 * Some warning stays until a second row is complete, because the steppers
 * only move between warnings.
 */
export function thresholdWarning({
	signers,
	threshold,
	totalWeight,
}: {
	signers: {
		name: string;
		weight: number;
		you?: boolean;
	}[];
	threshold: number;
	totalWeight: number;
}): string | null {
	const alone = signers.filter(
		(s) => s.weight >= threshold,
	);
	if (alone.length === 1) {
		const [{ name, weight, you }] = alone;
		if (signers.length === 1)
			return you
				? COPY.aloneOnlyYou
				: COPY.aloneOnlyNamed(name);
		return you
			? COPY.aloneYou(weight, threshold)
			: COPY.aloneNamed(name, weight, threshold);
	}
	if (alone.length > 1) {
		const highest = Math.max(...alone.map((s) => s.weight));
		const names = alone.map((s, i) =>
			s.you
				? i === 0
					? COPY.you
					: COPY.youInline
				: s.name,
		);
		return COPY.aloneMany(joinList(names, 'or'), highest);
	}
	// Everyone is needed when leaving any one signer out drops the rest
	// below the threshold: weights 2 and 2 with a threshold of 3, not only
	// a threshold at the total.
	if (
		signers.length > 0 &&
		signers.every((s) => totalWeight - s.weight < threshold)
	)
		return COPY.everyoneMustSign;
	return null;
}

/**
 * The threshold bar, drawn like the invitation's weight bar: the weight
 * the threshold needs as accepted, the rest as pending. One segment per
 * unit of weight up to the cap, then two runs whose accepted part keeps
 * a minimum width so a small threshold stays visible. The accepted
 * weight never drops below one, so with no weight yet the bar still
 * shows the one unit the threshold starts at rather than nothing.
 */
export function thresholdBar(
	threshold: number,
	totalWeight: number,
): WeightBarLayout {
	return weightBarLayout(
		[
			{
				weight: Math.max(
					Math.min(threshold, totalWeight),
					1,
				),
				tone: 'accepted',
			},
			{
				weight: Math.max(totalWeight - threshold, 0),
				tone: 'pending',
			},
		],
		threshold,
	);
}

/** What the success banner calls an invited signer. */
export function invitedName(
	signer: Pick<SignerDraft, 'label' | 'key'>,
) {
	const label = signer.label.trim();
	if (label) return label;
	const { address } = validatePublicKey(signer.key.trim());
	return address ? formatAddress(address) : COPY.aSigner;
}
