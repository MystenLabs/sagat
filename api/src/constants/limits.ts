// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

export const LIMITS = {
	/** how many members a multisig has, at least and at most. */
	minMembersPerMultisig: 2,
	maxMembersPerMultisig: 10,
	/** how many multisigs a public key can be part of. */
	maxMultisigsPerPublicKey: 50,
	/** how many external proposers a multisig can have. */
	maxProposersPerMultisig: 5,
	/** how many extra public keys one `POST /addresses` can register. */
	maxExtraPublicKeys: 150,
	/** how many addresses one session can connect, to control querying depth. */
	maxSessionAddresses: 10,
	/** The maximum expiry for signed messages we receive */
	maxSignatureExpiry: 60 * 60 * 1000,
	/** The maximum number of proposals to return per page. */
	maxProposalsPerPage: 100,
	/** The maximum number of account events to return per page. */
	maxAccountEventsPerPage: 100,
	/** The largest transaction we accept, twice Sui's current 128 KiB so a
	 * protocol change doesn't break us. It only stops huge payloads before
	 * they are parsed; Sui enforces its own limits. */
	maxTransactionBytes: 256 * 1024,
	/** The largest request body, which fits the largest transaction in
	 * base64 (about 350 KB) with its signature and description. */
	maxRequestBodyBytes: 512 * 1024,
	/** How long one call to a Sui node may take before it fails as timed
	 * out. */
	nodeCallDeadlineMs: 5_000,
	/** How long the server waits for a request's response before it drops
	 * the connection. Several node calls in a row, each waiting out the
	 * primary node and then the fallback, fit in it. */
	requestIdleTimeoutS: 30,
};
