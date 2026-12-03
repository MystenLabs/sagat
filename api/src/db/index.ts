// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import {
	dbConnectionPoolSize,
	dbQueryErrors,
} from '../metrics';
import { wholeNumberEnv } from '../utils/env';
import { databaseUrl } from './database-url';
import {
	SchemaAccountAcceptances,
	SchemaAccountAliases,
	SchemaAccountAliasState,
	SchemaAccountEvents,
	SchemaAccountKeys,
	SchemaAccountProposers,
	SchemaAccounts,
	SchemaAccountSignerSets,
	SchemaAddresses,
	SchemaIndexerState,
	SchemaProposals,
	SchemaProposalSignatures,
	SchemaSignerSetMembers,
	SchemaSignerSets,
} from './schema';

const IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000;

const poolMax = wholeNumberEnv('DATABASE_POOL_MAX', {
	fallback: 30,
	min: 1,
});
const poolMin = wholeNumberEnv('DATABASE_POOL_MIN', {
	fallback: 2,
	min: 0,
});
if (poolMin > poolMax)
	throw new Error(
		'DATABASE_POOL_MIN must not be larger than DATABASE_POOL_MAX',
	);

// Create a connection pool with configuration
const pool = new Pool({
	connectionString: databaseUrl(),
	max: poolMax,
	min: poolMin,
	idleTimeoutMillis: 30000,
	connectionTimeoutMillis: 2000,
	keepAlive: true,
	idle_in_transaction_session_timeout:
		IDLE_IN_TRANSACTION_TIMEOUT_MS,
});

// Without this, a connection lost mid-request crashes the process.
pool.on('connect', (client) => {
	client.on('error', (err) => {
		// eslint-disable-next-line no-console
		console.error('Database connection lost', err);
	});
});

// Update pool metrics
const updatePoolMetrics = () => {
	dbConnectionPoolSize.set(
		{ state: 'total' },
		pool.totalCount,
	);
	dbConnectionPoolSize.set(
		{ state: 'idle' },
		pool.idleCount,
	);
	dbConnectionPoolSize.set(
		{ state: 'waiting' },
		pool.waitingCount,
	);
};

// Update metrics every 10 seconds
setInterval(updatePoolMetrics, 10000);

// Initial metrics update
updatePoolMetrics();

// The pool has already dropped the client; later queries open a new one.
pool.on('error', () => {
	// eslint-disable-next-line no-console
	console.error('Idle database connection lost');
	dbQueryErrors.inc({
		operation: 'pool',
		table: 'unknown',
	});
});

// Create drizzle instance with the pool and schema
export const db = drizzle(pool, {
	schema: {
		SchemaAddresses,
		SchemaAccounts,
		SchemaSignerSets,
		SchemaSignerSetMembers,
		SchemaProposals,
		SchemaAccountProposers,
		SchemaProposalSignatures,
		SchemaAccountAliases,
		SchemaAccountAliasState,
		SchemaIndexerState,
		SchemaAccountSignerSets,
		SchemaAccountKeys,
		SchemaAccountEvents,
		SchemaAccountAcceptances,
	},
});
