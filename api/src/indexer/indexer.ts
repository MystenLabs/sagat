// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// What every indexer shares: its state, its health and its retries.

import { setTimeout as sleep } from 'node:timers/promises';
import {
	SuiStreamError,
	type SuiClientTypes,
} from '@mysten/sui/client';
import { SuiGraphQLRequestError } from '@mysten/sui/graphql';
import {
	RpcError,
	type SuiGrpcClient,
} from '@mysten/sui/grpc';
import { DrizzleQueryError } from 'drizzle-orm';

import { LIMITS } from '../constants/limits';
import { toError } from '../errors';
import {
	indexerConnects,
	indexerLastFrame,
	indexerNodeTip,
	indexerStates,
	indexerStops,
} from '../metrics';
import {
	saveIndexerState,
	type IndexerKey,
} from '../services/indexer-state.service';
import { type SuiNetwork } from '../utils/client';

const RETRY_DELAY_MS = 5_000;
// The node sends a progress frame every few seconds.
const SILENCE_LIMIT_MS = 30_000;
const MAX_NODE_TIP_AGE_MS = 60_000;
const STUCK_AFTER_MS = 5 * 60_000;

const RUNNING_STATES = [
	'starting',
	'filling',
	'catching_up',
	'following',
] as const;

const STOP_REASONS = [
	'unavailable',
	'rate_limited',
	'server_error',
	'silent',
	'node_behind',
	'history_unavailable',
	'token_refused',
	'wrong_network',
	'unreadable_transaction',
	'database',
	'apply_failed',
	'stream_error',
] as const;

type StopReason = (typeof STOP_REASONS)[number];
type State = (typeof RUNNING_STATES)[number] | StopReason;

// After these the state is dropped, so the next attempt fills again.
const REFILL_REASONS: State[] = [
	'history_unavailable',
	'token_refused',
];

export class IndexerStop extends Error {
	constructor(
		readonly reason: StopReason,
		cause: unknown,
	) {
		super(messageOf(cause), { cause });
	}
}

// A failed query's own message holds its parameters.
export const messageOf = (error: unknown) =>
	error instanceof DrizzleQueryError && error.cause
		? error.cause.message
		: toError(error).message;

const RETRY_REASONS: Record<
	SuiClientTypes.RetryReason,
	StopReason
> = {
	Unavailable: 'unavailable',
	RateLimited: 'rate_limited',
	ServerError: 'server_error',
};

const STREAM_ERRORS: Partial<
	Record<SuiStreamError['code'], StopReason>
> = {
	Disconnected: 'unavailable',
	HistoryUnavailable: 'history_unavailable',
	IncompatibleToken: 'token_refused',
	InvalidToken: 'token_refused',
};

// As the SDK's streams decide what to retry.
const RPC_ERRORS: Record<string, StopReason> = {
	UNAVAILABLE: 'unavailable',
	DATA_LOSS: 'unavailable',
	CANCELLED: 'unavailable',
	ABORTED: 'unavailable',
	RESOURCE_EXHAUSTED: 'rate_limited',
	DEADLINE_EXCEEDED: 'server_error',
	UNKNOWN: 'server_error',
	INTERNAL: 'server_error',
	// A pruned object version.
	OUT_OF_RANGE: 'history_unavailable',
};

const reasonOf = (error: unknown): StopReason => {
	if (error instanceof SuiStreamError)
		return STREAM_ERRORS[error.code] ?? 'stream_error';
	if (error instanceof RpcError)
		return RPC_ERRORS[error.code] ?? 'stream_error';
	if (
		error instanceof SuiGraphQLRequestError &&
		error.reason
	)
		return RETRY_REASONS[error.reason];
	if (error instanceof DrizzleQueryError) return 'database';
	if (
		error instanceof DOMException &&
		error.name === 'TimeoutError'
	)
		return 'server_error';
	return 'stream_error';
};

export const toStop = (error: unknown) => {
	if (error instanceof IndexerStop) return error;
	const reason = reasonOf(error);
	return new IndexerStop(
		reason,
		// Its own message names a checkpoint that keeps moving.
		reason === 'history_unavailable'
			? 'the history needed is pruned'
			: error,
	);
};

export const needsRefill = (error: unknown) =>
	REFILL_REASONS.includes(toStop(error).reason);

type Indexer = IndexerKey & {
	state: State;
	message?: string;
	since: Date;
	lastFrameAt: Date | null;
	lastStepAt: number;
};

// By kind, then by network.
const indexers = new Map<
	IndexerKey['kind'],
	Map<SuiNetwork, Indexer>
>();

const labelsOf = ({ kind, network }: IndexerKey) => ({
	kind,
	network,
});

const step = (indexer: Indexer) => {
	indexer.lastStepAt = Date.now();
};

const showState = (indexer: Indexer) => {
	const { kind, network, state, message } = indexer;
	for (const name of [...RUNNING_STATES, ...STOP_REASONS])
		indexerStates.set(
			{ ...labelsOf(indexer), state: name },
			name === state ? 1 : 0,
		);
	// eslint-disable-next-line no-console
	console.log(
		`Indexer ${kind} on ${network}: ${state}${message ? ` (${message})` : ''}`,
	);
};

const startIndexer = (key: IndexerKey) => {
	const indexer: Indexer = {
		...key,
		state: 'starting',
		since: new Date(),
		lastFrameAt: null,
		lastStepAt: Date.now(),
	};
	const ofKind = indexers.get(key.kind) ?? new Map();
	indexers.set(key.kind, ofKind.set(key.network, indexer));
	// A counter that is born at 1 hides its first increase.
	indexerConnects.inc(labelsOf(key), 0);
	for (const reason of STOP_REASONS)
		indexerStops.inc({ ...labelsOf(key), reason }, 0);
	showState(indexer);
	return indexer;
};

export const setState = (
	indexer: Indexer,
	state: State,
	message?: string,
) => {
	if (
		indexer.state === state &&
		indexer.message === message
	)
		return;
	// From the first stop or follow on, catching up is not shown, except after one of REFILL_REASONS.
	if (
		(state === 'filling' || state === 'catching_up') &&
		!['starting', 'filling', ...REFILL_REASONS].includes(
			indexer.state,
		)
	)
		return;
	if (indexer.state !== state) {
		indexer.state = state;
		indexer.since = new Date();
		step(indexer);
	}
	indexer.message = message;
	showState(indexer);
};

export const indexerHealth = (now = Date.now()) => {
	const all = [...indexers.values()].flatMap((ofKind) => [
		...ofKind.values(),
	]);
	const stuck = all.some(
		({ lastStepAt }) => now - lastStepAt > STUCK_AFTER_MS,
	);
	const following = all.every(
		({ state }) => state === 'following',
	);
	return {
		status: stuck ? 'stuck' : following ? 'ok' : 'stalled',
		indexers: Object.fromEntries(
			[...indexers].map(([kind, ofKind]) => [
				kind,
				Object.fromEntries(
					[...ofKind].map(
						([network, { state, since, lastFrameAt }]) => [
							network,
							{ state, since, lastFrameAt },
						],
					),
				),
			]),
		),
	};
};

export type Attempt = {
	indexer: Indexer;
	signal: AbortSignal;
	silenceLimitMs: number;
	maxNodeTipAgeMs: number;
	followed: boolean;
};

export const readFrames = async <Frame>(
	{ indexer, signal, silenceLimitMs }: Attempt,
	open: (
		options: Pick<
			SuiClientTypes.StreamOptions,
			'signal' | 'onStatus'
		>,
	) => AsyncGenerator<Frame>,
	// The SDK reconnects on its own only if `reconnect` is set.
	reconnect: boolean,
	handle: (frame: Frame, askedAt: Date) => Promise<void>,
) => {
	const silence = new AbortController();
	let retrying: IndexerStop | undefined;
	const frames = open({
		signal: AbortSignal.any([signal, silence.signal]),
		onStatus: (status) => {
			if (status.$kind === 'Connected')
				retrying = undefined;
			if (status.$kind !== 'Retrying') return;
			retrying = new IndexerStop(
				RETRY_REASONS[status.reason],
				status.error,
			);
			if (!reconnect) throw retrying;
		},
	});
	try {
		while (true) {
			const askedAt = new Date();
			const timer = setTimeout(
				() =>
					silence.abort(
						retrying ??
							new IndexerStop(
								'silent',
								`no frame for ${silenceLimitMs / 1000} s`,
							),
					),
				silenceLimitMs,
			);
			const next = await frames
				.next()
				.finally(() => clearTimeout(timer));
			if (next.done) return;
			step(indexer);
			await handle(next.value, askedAt);
		}
	} finally {
		await frames.return(undefined);
	}
};

export const withDeadline = (signal: AbortSignal) =>
	AbortSignal.any([
		signal,
		AbortSignal.timeout(LIMITS.nodeCallDeadlineMs),
	]);

// Genesis checkpoint digests. Devnet and localnet start over.
const CHAIN_IDS: Partial<Record<SuiNetwork, string>> = {
	mainnet: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S',
	testnet: '69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD',
};

export const checkChain = (
	{ network }: IndexerKey,
	chainId: string | undefined,
) => {
	const expected = CHAIN_IDS[network];
	if (expected && chainId !== expected)
		throw new IndexerStop(
			'wrong_network',
			`expected chain ${expected}, got ${chainId || 'none'}`,
		);
};

// The node's newest checkpoint. A node that is behind keeps sending frames, so it is not followed.
export const readNodeTip = async (
	{ indexer, signal, maxNodeTipAgeMs }: Attempt,
	client: SuiGrpcClient,
) => {
	const readAt = new Date();
	const { response } =
		await client.ledgerService.getServiceInfo(
			{},
			{ abort: withDeadline(signal) },
		);
	checkChain(indexer, response.chainId);
	const { checkpointHeight, timestamp } = response;
	if (checkpointHeight === undefined || !timestamp)
		throw new IndexerStop(
			'stream_error',
			'the node does not report its newest checkpoint',
		);
	const tipAt = Number(timestamp.seconds);
	indexerNodeTip.set(labelsOf(indexer), tipAt);
	const at = new Date(tipAt * 1000);
	if (Date.now() - at.getTime() > maxNodeTipAgeMs)
		throw new IndexerStop(
			'node_behind',
			`its newest checkpoint is over ${maxNodeTipAgeMs / 1000} s old`,
		);
	return { checkpoint: checkpointHeight, at, readAt };
};

export const markStored = (indexer: Indexer) => {
	indexer.lastFrameAt = new Date();
	indexerLastFrame.setToCurrentTime(labelsOf(indexer));
};

export const saveFrame = async (
	indexer: Indexer,
	resumeToken: string,
	coveredThrough?: Date,
) => {
	await saveIndexerState(indexer, {
		resumeToken,
		coveredThrough,
	});
	markStored(indexer);
};

export type IndexerOptions = {
	retryDelayMs?: number;
	silenceLimitMs?: number;
	maxNodeTipAgeMs?: number;
};

// Runs `follow` again after each stop, until `signal` aborts.
export const runIndexer = async (
	key: IndexerKey,
	signal: AbortSignal,
	follow: (attempt: Attempt) => Promise<void>,
	{
		retryDelayMs = RETRY_DELAY_MS,
		silenceLimitMs = SILENCE_LIMIT_MS,
		maxNodeTipAgeMs = MAX_NODE_TIP_AGE_MS,
	}: IndexerOptions = {},
) => {
	const indexer = startIndexer(key);
	while (!signal.aborted) {
		step(indexer);
		const attempt = {
			indexer,
			signal,
			silenceLimitMs,
			maxNodeTipAgeMs,
			followed: false,
		};
		try {
			await follow(attempt);
		} catch (error) {
			if (signal.aborted) return;
			const stop = toStop(error);
			indexerStops.inc({
				...labelsOf(indexer),
				reason: stop.reason,
			});
			// Servers end live streams as a matter of routine; shown only if the next attempt fails too.
			if (!(
				attempt.followed && stop.reason === 'unavailable'
			))
				setState(indexer, stop.reason, stop.message);
		}
		await sleep(retryDelayMs, undefined, { signal }).catch(
			() => {},
		);
	}
};
