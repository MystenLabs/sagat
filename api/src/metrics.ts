// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	collectDefaultMetrics,
	Counter,
	Gauge,
	Histogram,
	Registry,
} from 'prom-client';

// Single registry for all metrics
export const register = new Registry();

// Enable default metrics collection (Node.js runtime metrics)
collectDefaultMetrics({ register });

// HTTP Request Metrics
export const httpRequestDuration = new Histogram({
	name: 'http_request_duration_seconds',
	help: 'Duration of HTTP requests in seconds',
	labelNames: ['method', 'route', 'status_code'],
	registers: [register],
});

export const httpRequestTotal = new Counter({
	name: 'http_requests_total',
	help: 'Total number of HTTP requests',
	labelNames: ['method', 'route', 'status_code'],
	registers: [register],
});

// Authentication Metrics
export const authAttempts = new Counter({
	name: 'auth_attempts_total',
	help: 'Total number of authentication attempts',
	labelNames: ['status'],
	registers: [register],
});

export const activeJwtTokens = new Gauge({
	name: 'active_jwt_tokens',
	help: 'Number of active JWT tokens',
	registers: [register],
});

// Multisig Transaction Metrics
// We use counters for all events and derive state using PromQL
// This avoids expensive database queries while maintaining real-time accuracy

export const MultisigEventType = {
	PROPOSAL_CREATED: 'proposal_created',
	SIGNATURE_ADDED: 'signature_added',
	PROPOSAL_CANCELLED: 'proposal_cancelled',
	PROPOSAL_SUCCESS: 'proposal_success',
	PROPOSAL_FAILURE: 'proposal_failure',
	PROPOSAL_EXPIRED: 'proposal_expired',
} as const;

export type MultisigEventType =
	(typeof MultisigEventType)[keyof typeof MultisigEventType];

export const multisigProposalEvents = new Counter({
	name: 'multisig_proposal_events_total',
	help: 'Total number of multisig proposal events (derive state with PromQL)',
	labelNames: ['network', 'event_type'] as const,
	registers: [register],
});

// Example PromQL queries to derive state from events:
// - Pending: multisig_proposal_events_total{event_type="proposal_created"}
//           - multisig_proposal_events_total{event_type="proposal_cancelled"}
//           - multisig_proposal_events_total{event_type="proposal_success"}
//           - multisig_proposal_events_total{event_type="proposal_failure"}
//           - multisig_proposal_events_total{event_type="proposal_expired"}
// - Cancelled: multisig_proposal_events_total{event_type="proposal_cancelled"}
// - Success: multisig_proposal_events_total{event_type="proposal_success"}
// - Failed: multisig_proposal_events_total{event_type="proposal_failure"}
// - Expired: multisig_proposal_events_total{event_type="proposal_expired"}
// - Signatures: multisig_proposal_events_total{event_type="signature_added"}

// Database Metrics
export const dbQueryDuration = new Histogram({
	name: 'db_query_duration_seconds',
	help: 'Duration of database queries in seconds',
	labelNames: ['operation', 'table'],
	registers: [register],
});

export const dbConnectionPoolSize = new Gauge({
	name: 'db_connection_pool_size',
	help: 'Number of connections in the database pool',
	labelNames: ['state'],
	registers: [register],
});

export const dbQueryErrors = new Counter({
	name: 'db_query_errors_total',
	help: 'Total number of database query errors',
	labelNames: ['operation', 'table'],
	registers: [register],
});

// RPC Metrics
export const rpcRequestDuration = new Histogram({
	name: 'rpc_request_duration_seconds',
	help: 'Duration of RPC requests in seconds',
	labelNames: ['network', 'method'],
	registers: [register],
});

export const rpcRequestErrors = new Counter({
	name: 'rpc_request_errors_total',
	help: 'Total number of RPC request errors',
	labelNames: ['network', 'method', 'error_type'],
	registers: [register],
});

// Alias Read Metrics
export const aliasReads = new Counter({
	name: 'alias_reads_total',
	help: 'Total number of account alias sets read from a node',
	labelNames: ['network', 'status'],
	registers: [register],
});

export const aliasReadLastSuccess = new Gauge({
	name: 'alias_read_last_success_timestamp_seconds',
	help: 'Unix time of the newest successful alias read',
	labelNames: ['network'],
	registers: [register],
});

export const aliasStateUnavailable = new Counter({
	name: 'alias_state_unavailable_total',
	help: 'Total number of requests refused because the alias state could not be checked',
	labelNames: ['network'],
	registers: [register],
});

export const aliasStaleRefreshes = new Counter({
	name: 'alias_stale_refreshes_total',
	help: 'Total number of accounts with stale alias state a request met: `skipped` the chain read, or read the chain because the network was `not_covered`',
	labelNames: ['network', 'outcome'],
	registers: [register],
});

// Indexer Metrics
export const indexerStates = new Gauge({
	name: 'indexer_state',
	help: '1 for the state the indexer is in, 0 for the others',
	labelNames: ['kind', 'network', 'state'],
	registers: [register],
});

export const indexerLastFrame = new Gauge({
	name: 'indexer_last_frame_timestamp_seconds',
	help: 'Unix time the indexer last stored a frame, progress included',
	labelNames: ['kind', 'network'],
	registers: [register],
});

export const indexerLastChange = new Gauge({
	name: 'indexer_last_change_timestamp_seconds',
	help: 'Chain time of the newest change the indexer read',
	labelNames: ['kind', 'network'],
	registers: [register],
});

export const indexerNodeTip = new Gauge({
	name: 'indexer_node_tip_timestamp_seconds',
	help: 'Chain time of the node’s newest checkpoint, as last read before following',
	labelNames: ['kind', 'network'],
	registers: [register],
});

export const indexerConnects = new Counter({
	name: 'indexer_connects_total',
	help: 'Total number of times the indexer connected to a node that is current',
	labelNames: ['kind', 'network'],
	registers: [register],
});

export const indexerStops = new Counter({
	name: 'indexer_stops_total',
	help: 'Total number of times the indexer stopped, by reason',
	labelNames: ['kind', 'network', 'reason'],
	registers: [register],
});

export const aliasChangesStored = new Counter({
	name: 'alias_changes_stored_total',
	help: 'Total number of alias sets the indexer wrote to the mirror, of any address',
	labelNames: ['network'],
	registers: [register],
});

export const aliasChangesApplied = new Counter({
	name: 'alias_changes_applied_total',
	help: 'Total number of alias sets of accounts the indexer wrote to the mirror',
	labelNames: ['network'],
	registers: [register],
});

// No database polling needed for the multisig state!
// All multisig state is derived from event counters using PromQL
// This is real-time, accurate, and has zero database overhead
