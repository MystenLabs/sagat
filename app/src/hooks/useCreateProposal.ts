// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	useCurrentAccount,
	useDAppKit,
} from '@mysten/dapp-kit-react';
import {
	checkSignerChange,
	namedChain,
	readCompositionNote,
} from '@mysten/sagat';
import type { Account } from '@mysten/sagat/v1';
import { Transaction } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import {
	useMutation,
	useQueryClient,
} from '@tanstack/react-query';
import { useState } from 'react';

import { content } from '@/content';
import { useApiAuth } from '@/contexts/ApiAuthContext';
import { readNodeFacts } from '@/hooks/useAliasSets';
import { SignersChangedError } from '@/hooks/useExecuteProposal';
import { shownApiError } from '@/lib/api-errors';
import { checkNewProposal } from '@/lib/new-proposal';
import {
	checkSignerOnNetwork,
	shownActingSets,
} from '@/lib/proposal-integrity';
import { walletJsonAllowingAliasCalls } from '@/lib/proposalUtils';
import {
	SignersRefusedError,
	SignersUncheckedError,
} from '@/lib/signers-refused';
import { toast } from '@/lib/toast';
import { readTransactionBytes } from '@/lib/transaction-preview';
import { SignatureDeclinedError } from '@/lib/wallet-session';

import { useNetwork } from '../contexts/NetworkContext';
import { apiV1Client } from '../lib/api';
import { MutationKeys } from '../lib/queryKeys';
import { writeProposal } from './useGetProposal';

/** The bytes aren't sent from the pod or another address pays their gas. Nothing was signed. */
export class BytesNotFromPodError extends Error {
	constructor() {
		super(content.newProposal.bytesNotFromPod);
		this.name = 'BytesNotFromPodError';
	}
}

/** The bytes name a chain other than the node's. Nothing was signed. */
export class ChainMismatchError extends Error {
	constructor() {
		super(content.common.wrongChain);
		this.name = 'ChainMismatchError';
	}
}

/**
 * What to show for a failed create: why the bytes were refused before
 * signing, the API's reason when it refused the proposal, else the
 * generic line. Null for a declined signature, which is a toast alone.
 */
export function createFailedLine(
	error: Error | null,
): string | null {
	if (!error || error instanceof SignatureDeclinedError)
		return null;
	if (
		error instanceof BytesNotFromPodError ||
		error instanceof SignersRefusedError ||
		error instanceof ChainMismatchError ||
		error instanceof SignersUncheckedError ||
		error instanceof SignersChangedError
	)
		return error.message;
	return shownApiError(
		error,
		content.newProposal.createFailed,
	);
}

// A malformed note is left to the API to refuse.
function carriesNote(transaction: Transaction) {
	try {
		return !!readCompositionNote(transaction.getData());
	} catch {
		return false;
	}
}

interface CreateProposalParams {
	multisig: Pick<Account, 'address' | 'signerSets'>;
	transactionData: string;
	description?: string;
	/** For a signer change that adds a set: a name per key of it, null for none. */
	labels?: (string | null)[];
}

export function useCreateProposal() {
	const { network } = useNetwork();
	const currentAccount = useCurrentAccount();
	const queryClient = useQueryClient();
	const dappKit = useDAppKit();
	const { currentAddress } = useApiAuth();
	// Only while the wallet is signing; the mutation goes on to save.
	const [awaitingWallet, setAwaitingWallet] =
		useState(false);

	const mutation = useMutation({
		mutationKey: [MutationKeys.CreateProposal],
		mutationFn: async ({
			multisig,
			transactionData,
			description,
			labels,
		}: CreateProposalParams) => {
			if (!currentAddress || !currentAccount) {
				throw new Error(content.errors.noConnectedAccount);
			}

			// Refused before the wallet opens, so no signature leaves it.
			const refused = checkNewProposal(
				multisig,
				transactionData,
				currentAccount.address,
			);
			if (refused === 'bytes')
				throw new BytesNotFromPodError();
			if (refused)
				throw new SignersRefusedError(refused, network);

			const node = await readNodeFacts(
				queryClient,
				dappKit.getClient(network),
				network,
				multisig.address,
			);
			const onNetwork = checkSignerOnNetwork({
				shown: shownActingSets(multisig),
				signerAddress: currentAccount.address,
				namedChain: namedChain(
					readTransactionBytes(transactionData).transaction,
				),
				node,
			});
			if (onNetwork === 'chain')
				throw new ChainMismatchError();
			if (onNetwork === 'unchecked')
				throw new SignersUncheckedError(network);
			if (onNetwork)
				throw new SignersRefusedError(onNetwork, network);

			// Parse transaction data
			const transaction = Transaction.from(transactionData);
			if (carriesNote(transaction)) {
				if (node.aliases.kind !== 'read')
					throw new SignersUncheckedError(network);
				try {
					checkSignerChange(
						transaction.getData(),
						node.aliases.aliases,
					);
				} catch {
					throw new SignersChangedError(network);
				}
			}

			// Review showed the alias warning, or the app built the change.
			const walletJson =
				await walletJsonAllowingAliasCalls(transactionData);

			// The wallet builds and signs it. Anything thrown here comes from
			// the wallet, so nothing has been sent yet.
			let signatureResult;
			setAwaitingWallet(true);
			try {
				signatureResult = await dappKit.signTransaction({
					transaction: walletJson,
					account: currentAccount,
				});
			} catch (cause) {
				throw new SignatureDeclinedError(cause);
			} finally {
				setAwaitingWallet(false);
			}

			return apiV1Client.createProposal({
				accountAddress: normalizeSuiAddress(
					multisig.address,
				),
				transactionBytes: transactionData,
				signature: signatureResult.signature as string,
				description,
				labels,
				network,
			});
		},
		onSuccess: async (proposal) => {
			await writeProposal(queryClient, proposal);
			toast.success(content.toasts.proposalCreated);
		},
	});

	return { ...mutation, awaitingWallet };
}
