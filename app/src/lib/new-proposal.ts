// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// The rules of the new-proposal wizard, kept free of React: the proposal
// types, what blocks Review on a transfer, the generated title, and how
// pasted bytes are read. Its messages come from content.ts.
import { namedChain } from '@mysten/sagat';
import type { Account } from '@mysten/sagat/v1';
import type { ClientWithCoreApi } from '@mysten/sui/client';
import {
	Transaction,
	TransactionDataBuilder,
} from '@mysten/sui/transactions';
import {
	formatAddress,
	isValidSuiAddress,
	normalizeSuiAddress,
	toBase64,
} from '@mysten/sui/utils';

import { content } from '../content';
import { addressStatus } from './address-field';
import {
	formatCoinAmount,
	formatInputAmount,
	isSuiCoinType,
	MAX_GAS_PAYMENT_OBJECTS,
	parseAmount,
	type SuiGasCoins,
} from './coins';
import { VALIDATION } from './constants';
import {
	HIDDEN_EXCEPT_LINE_BREAKS,
	stripHiddenCharacters,
	textLength,
} from './create-multisig';
import { checkPodSigners } from './proposal-integrity';
import { sameAddress } from './sui-utils';
import { errorMessage } from './utils';

const COPY = content.newProposal;

export type ProposalType = 'transfer' | 'bytes';

/** The radio cards on the Type step, in order. */
export const PROPOSAL_TYPES: readonly {
	id: ProposalType;
	title: string;
	description: string;
}[] = [
	{ id: 'transfer', ...COPY.types.transfer },
	{ id: 'bytes', ...COPY.types.bytes },
];

/** What Details hands to Review: the built transaction and its title. */
export interface ReadyProposal {
	bytes: string;
	title: string;
}

/** A transfer as typed on the Details step. */
export interface TransferDraft {
	coinType: string;
	/** As typed, in whole units ("1,234.5"). */
	amount: string;
	recipient: string;
}

export const TITLE_MAX =
	VALIDATION.MAX_PROPOSAL_DESCRIPTION_LENGTH;

/**
 * The wizard's route. `type` lands on Details for that type, `coinType`
 * preselects the asset to send.
 */
export function newProposalPath(
	address: string,
	params: { type?: ProposalType; coinType?: string } = {},
): string {
	const query = new URLSearchParams();
	if (params.type) query.set('type', params.type);
	if (params.coinType) query.set('asset', params.coinType);
	const search = query.toString();
	return `/multisig/${address}/proposals/new${search ? `?${search}` : ''}`;
}

/** The `type` query parameter, or null when absent or unknown. */
export function proposalTypeFromQuery(
	value: string | null,
): ProposalType | null {
	return (
		PROPOSAL_TYPES.find((type) => type.id === value)?.id ??
		null
	);
}

/**
 * The default title of a transfer, "Send 3,850,000 USDC to 0x8d4a…3f10",
 * or null until the amount, the symbol and a valid recipient are there.
 * `max` is set when the transfer sends the gas coin, so the recipient
 * gets the amount minus gas: `whole` takes the balance ("Send all SUI to
 * 0x8d4a…3f10"), `partial` leaves some behind ("Send up to 130.5 SUI to
 * 0x8d4a…3f10").
 */
export function transferTitle({
	rawAmount,
	decimals,
	symbol,
	recipient,
	max,
}: {
	rawAmount: bigint | null;
	decimals: number | null;
	symbol: string | null;
	recipient: string;
	max?: 'whole' | 'partial';
}): string | null {
	const to = recipient.trim();
	const coin = symbol ? stripHiddenCharacters(symbol) : '';
	if (
		rawAmount === null ||
		rawAmount <= 0n ||
		decimals === null ||
		!coin ||
		!isValidSuiAddress(to)
	)
		return null;
	const shortRecipient = formatAddress(
		normalizeSuiAddress(to),
	);
	if (max === 'whole')
		return COPY.transferTitleAll(coin, shortRecipient);
	const amount = formatCoinAmount(
		rawAmount.toString(),
		decimals,
	);
	return max === 'partial'
		? COPY.transferTitleUpTo(amount, coin, shortRecipient)
		: COPY.transferTitle(amount, coin, shortRecipient);
}

export interface TransferCheck {
	assetError: string | null;
	/** Null while the field is empty, which still blocks Review. */
	amountError: string | null;
	/** Null while the field is empty, which still blocks Review. */
	recipientError: string | null;
	recipientValid: boolean;
	/** The amount in on-chain units once it parses. */
	rawAmount: bigint | null;
	/**
	 * True when the amount is what Max fills on SUI, usually the whole
	 * balance, unless that is the address balance alone (see
	 * `maxTransfer`). The transfer then sends the gas coin itself, so the
	 * recipient gets that amount minus the gas fee.
	 */
	transferAllSui: boolean;
	canReview: boolean;
}

/**
 * The Details checks for a transfer. `balance` (raw units) and
 * `decimals` are the chosen asset's, null while unknown; amounts are
 * only checked once both are known. `maxAmount` is the raw amount Max
 * fills (`maxTransfer`), the balance when left out. Below the balance,
 * it is also the most the transfer can send. Null means Max is not
 * known yet (SUI before its coins are listed): Review waits for it.
 * `addressBalanceOnly` comes from `maxTransfer` too.
 */
export function checkTransfer({
	draft,
	balance,
	decimals,
	symbol,
	maxAmount,
	addressBalanceOnly = false,
}: {
	draft: TransferDraft;
	balance: string | null;
	decimals: number | null;
	symbol: string | null;
	maxAmount?: bigint | null;
	addressBalanceOnly?: boolean;
}): TransferCheck {
	const assetError = draft.coinType
		? null
		: COPY.chooseAsset;

	let amountError: string | null = null;
	let rawAmount: bigint | null = null;
	const held = toBigInt(balance);
	if (draft.amount.trim() && decimals !== null) {
		rawAmount = parseAmount(draft.amount, decimals);
		if (rawAmount === null)
			amountError = COPY.invalidAmount(decimals);
		else if (rawAmount === 0n)
			amountError = COPY.zeroAmount;
		else if (held !== null) {
			const shown = formatCoinAmount(
				held.toString(),
				decimals,
			);
			if (rawAmount > held)
				amountError = COPY.overBalance(
					symbol ?? COPY.unknownSymbol,
					shown,
				);
			else if (
				maxAmount != null &&
				maxAmount < held &&
				rawAmount > maxAmount
			)
				amountError = COPY.overMax(
					formatCoinAmount(maxAmount.toString(), decimals),
					symbol ?? COPY.unknownSymbol,
				);
		}
	}
	const sendsGasCoinAt =
		maxAmount === undefined ? held : maxAmount;
	const transferAllSui =
		isSuiCoinType(draft.coinType) &&
		!addressBalanceOnly &&
		sendsGasCoinAt !== null &&
		rawAmount !== null &&
		rawAmount === sendsGasCoinAt;

	const { valid: recipientValid, error: recipientError } =
		addressStatus(draft.recipient);

	return {
		assetError,
		amountError,
		recipientError,
		recipientValid,
		rawAmount,
		transferAllSui,
		canReview:
			!assetError &&
			!amountError &&
			!recipientError &&
			recipientValid &&
			decimals !== null &&
			held !== null &&
			maxAmount !== null &&
			rawAmount !== null &&
			rawAmount > 0n,
	};
}

/**
 * Whether the account holds no SUI to pay gas with: no SUI balance, or
 * one of 0. `balances` must be complete.
 */
export function lacksGas(
	balances: readonly {
		coinType: string;
		balance: string;
	}[],
): boolean {
	return !balances.some(
		(b) =>
			isSuiCoinType(b.coinType) &&
			(toBigInt(b.balance) ?? 0n) > 0n,
	);
}

/** Why a pod's transaction didn't build: no SUI for gas, read once from the node, else the error's own line. */
export async function buildFailedLine(
	client: ClientWithCoreApi,
	pod: string,
	error: unknown,
) {
	const sui = await client.core
		.getBalance({ owner: pod })
		.then(
			({ balance }) => balance.balance,
			() => null,
		);
	return sui === '0'
		? content.common.noGas
		: errorMessage(error, COPY.createFailed);
}

// The node's errors when a transfer leaves too little SUI for gas.
const SUI_SPLIT_SHORT =
	/^Transaction resolution failed: InsufficientCoinBalance in command 0$/;
const GAS_SELECTION_SHORT =
	/^Unable to perform gas selection due to insufficient SUI balance \(in address balance or coins\) for account 0x[0-9a-fA-F]+ to satisfy required budget \d+\.?$/;

/** Why a transfer didn't build: our own line when too little SUI is left for gas, else the node's reason. */
export function transferBuildFailed(
	reason: string,
	sendsSui: boolean,
	sendsMax: boolean,
): string {
	const gasShort =
		GAS_SELECTION_SHORT.test(reason) ||
		(sendsSui && SUI_SPLIT_SHORT.test(reason));
	if (!gasShort) return COPY.buildFailed(reason);
	return sendsSui && !sendsMax
		? COPY.noGasLeftSui
		: COPY.noGasToSend;
}

export interface MaxTransfer {
	/** What Max fills in, as the amount field reads it. */
	amount: string;
	rawAmount: bigint;
	/** Max is less than the balance: the rest needs more transfers. */
	partial: boolean;
	/** Max on SUI is the address balance, sent as an ordinary amount. */
	addressBalanceOnly: boolean;
}

/**
 * What Max fills in for the chosen coin, or null when there is nothing
 * to send. Max on SUI sends the gas coin when everything fits in it: at
 * most MAX_GAS_PAYMENT_OBJECTS coins, the address balance counting as one.
 * Otherwise it sends the address balance alone, as an ordinary amount, or
 * without one the first of those coins. `balance` is the coin's total
 * (coins and address balance); `gasCoins` the SUI coins a transfer can
 * spend (`useSuiGasCoins`), null for another coin or while unknown.
 */
export function maxTransfer({
	balance,
	addressBalance,
	gasCoins,
	decimals,
}: {
	balance: string;
	addressBalance: string;
	gasCoins: SuiGasCoins | null;
	decimals: number;
}): MaxTransfer | null {
	const total = toBigInt(balance);
	if (total === null) return null;
	const inAddress = toBigInt(addressBalance) ?? 0n;
	const coinCount = gasCoins?.count ?? 0;
	const addressBalanceOnly =
		coinCount >= MAX_GAS_PAYMENT_OBJECTS && inAddress > 0n;
	let spendable = total;
	if (addressBalanceOnly) spendable = inAddress;
	else if (gasCoins && coinCount > MAX_GAS_PAYMENT_OBJECTS)
		spendable = gasCoins.value;
	const partial = spendable < total;
	const rawAmount = partial ? spendable : total;
	if (rawAmount <= 0n) return null;
	return {
		amount: formatInputAmount(
			rawAmount.toString(),
			decimals,
		),
		rawAmount,
		partial,
		addressBalanceOnly,
	};
}

function toBigInt(value: string | null): bigint | null {
	if (value === null) return null;
	try {
		return BigInt(value);
	} catch {
		return null;
	}
}

/**
 * The error for a proposal title, or null when it is fine. The title is
 * optional, so only hidden characters or a long one are refused. Counts
 * code points after trimming. The limit is the app's own: only the
 * database column's 1,000 characters bind at the API.
 */
export function titleError(title: string): string | null {
	if (
		HIDDEN_EXCEPT_LINE_BREAKS.test(
			title.normalize('NFC').trim(),
		)
	)
		return COPY.titleInvalid;
	const length = textLength(title);
	if (length > TITLE_MAX) return COPY.titleTooLong(length);
	return null;
}

export type BytesCheck =
	| { kind: 'empty' }
	| { kind: 'unreadable' }
	/** JSON that still needs a client to build. */
	| { kind: 'unresolved' }
	| { kind: 'wrong-sender'; sender: string }
	/** Bytes whose gas another address pays. */
	| { kind: 'wrong-gas-owner'; owner: string }
	/** Bytes that name a chain other than the node's. */
	| { kind: 'wrong-chain' }
	/**
	 * `bytes` is the base64 to propose: the input without its whitespace,
	 * or the BCS a JSON transaction builds to.
	 */
	| { kind: 'ok'; bytes: string; commands: number };

/**
 * Reads a pasted transaction and compares its normalized sender, and
 * its gas owner when set, with `account`. Base64 BCS is read with all
 * whitespace dropped (a paste wrapped across lines is one transaction).
 * JSON, as Transaction#toJSON writes it, is read only when it is fully
 * resolved (the SDK's isFullyResolved: sender, gas and concrete inputs),
 * so it builds to bytes offline. `chain` is the node's chain identifier,
 * when known: bytes that name another one are refused.
 */
export function checkBytes(
	input: string,
	account: string,
	chain?: string | null,
): BytesCheck {
	const trimmed = input.trim();
	if (!trimmed) return { kind: 'empty' };
	const read = trimmed.startsWith('{')
		? readJson(trimmed)
		: readBase64(trimmed.replace(/\s/g, ''));
	if (read.kind !== 'read') return read;
	const { bytes, sender, gasOwner, commands, named } = read;
	if (!sender || !isValidSuiAddress(sender))
		return { kind: 'unreadable' };

	const normalized = normalizeSuiAddress(sender);
	if (normalized !== normalizeSuiAddress(account))
		return { kind: 'wrong-sender', sender: normalized };
	if (gasOwner && !sameAddress(gasOwner, account))
		return {
			kind: 'wrong-gas-owner',
			owner: normalizeSuiAddress(gasOwner),
		};
	if (named && chain && named !== chain)
		return { kind: 'wrong-chain' };
	return {
		kind: 'ok',
		bytes,
		commands,
	};
}

/**
 * Why `walletAddress` mustn't sign `bytes` for `multisig`, or null:
 * `signers`, the account's original signers don't make up its address;
 * `notSigner`, the wallet is in no set shown as acting; `bytes`, the
 * bytes aren't sent from the pod's address with it paying gas.
 */
export function checkNewProposal(
	multisig: Pick<Account, 'address' | 'signerSets'>,
	bytes: string,
	walletAddress: string,
): 'signers' | 'notSigner' | 'bytes' | null {
	const signers = checkPodSigners(multisig, walletAddress);
	if (signers.kind !== 'ok') return signers.kind;
	if (checkBytes(bytes, multisig.address).kind !== 'ok')
		return 'bytes';
	return null;
}

type ReadTransaction =
	| { kind: 'unreadable' | 'unresolved' }
	| {
			kind: 'read';
			bytes: string;
			sender: string | null | undefined;
			gasOwner: string | null | undefined;
			commands: number;
			/** The chain the bytes name, null when none. */
			named: string | null;
	  };

function readBase64(bytes: string): ReadTransaction {
	try {
		const data = Transaction.from(bytes).getData();
		return {
			kind: 'read',
			bytes,
			sender: data.sender,
			gasOwner: data.gasData.owner,
			commands: data.commands.length,
			named: namedChain(data),
		};
	} catch {
		return { kind: 'unreadable' };
	}
}

function readJson(json: string): ReadTransaction {
	let tx: Transaction;
	try {
		tx = Transaction.from(json);
	} catch {
		return { kind: 'unreadable' };
	}
	if (!tx.isFullyResolved()) return { kind: 'unresolved' };
	const data = tx.getData();
	try {
		// Once fully resolved, Transaction#build skips the resolver and
		// serializes these data, so this is its result without the await.
		const bytes =
			TransactionDataBuilder.restore(data).build();
		return {
			kind: 'read',
			bytes: toBase64(bytes),
			sender: data.sender,
			gasOwner: data.gasData.owner,
			commands: data.commands.length,
			named: namedChain(data),
		};
	} catch {
		return { kind: 'unreadable' };
	}
}

/** The status line under the bytes field; null while it is empty. */
export function bytesStatusText(
	check: BytesCheck,
	accountName: string,
): string | null {
	switch (check.kind) {
		case 'empty':
			return null;
		case 'unreadable':
			return COPY.unreadableBytes;
		case 'unresolved':
			return COPY.bytesUnresolved;
		case 'wrong-sender':
			return COPY.bytesWrongSender(
				formatAddress(check.sender),
				accountName,
			);
		case 'wrong-gas-owner':
			return COPY.bytesWrongGasOwner(
				formatAddress(check.owner),
				accountName,
			);
		case 'wrong-chain':
			return content.common.wrongChain;
		case 'ok':
			return COPY.bytesRead(check.commands);
	}
}
