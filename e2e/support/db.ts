// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Writes rows directly, for states the API refuses or only reaches with time.
import { type Proposal } from '@mysten/sagat/v1';

import { E2E } from './env';

const query = async (sql: string, values: string[]) => {
	// The API's db module reads `DATABASE_URL` when it loads.
	process.env.DATABASE_URL = E2E.databaseUrl;
	const { db } = await import('../../api/src/db');
	await db.$client.query(sql, values);
};

// Makes the API's next read of the account's alias set go to the chain.
export const ageAliasState = (account: string) =>
	query(
		`UPDATE account_alias_state SET observed_at = 'epoch'
		 WHERE account_address = $1 AND network = 'localnet'`,
		[account],
	);

// Drops when a key signed a proposal, as on rows from before times were kept.
export const forgetSignedAt = (
	{ digest }: Proposal,
	publicKey: string,
) =>
	query(
		`UPDATE proposal_signatures SET signed_at = NULL
		 FROM proposals
		 WHERE proposals.id = proposal_signatures.proposal_id
		 AND proposals.digest = $1 AND public_key = $2`,
		[digest, publicKey],
	);

// Stores other bytes for a proposal, with its proposer's signature over them.
export const replaceProposalBytes = (
	{ digest }: Proposal,
	replacement: Proposal,
	signature: string,
) =>
	query(
		`WITH replaced AS (
			UPDATE proposals SET digest = $2, transaction_bytes = $3
			WHERE digest = $1 RETURNING id
		 )
		 UPDATE proposal_signatures SET signature = $4
		 FROM replaced WHERE proposal_id = replaced.id`,
		[
			digest,
			replacement.digest,
			replacement.transactionBytes,
			signature,
		],
	);

// Records a public key under an address, whether or not the key is the address's.
export const recordAddress = (
	address: string,
	publicKey: string,
) =>
	query(
		`INSERT INTO addresses (address, public_key) VALUES ($1, $2)`,
		[address, publicKey],
	);
