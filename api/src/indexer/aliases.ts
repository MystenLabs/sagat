// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Follows the alias changes of a network, and keeps the mirror with them.

import {
	AddressAliasesBcs,
	deriveAliasesObjectId,
	type AliasSet,
} from '@mysten/sagat';
import { type SuiClientTypes } from '@mysten/sui/client';
import {
	SuiGraphQLClient,
	SuiGraphQLRequestError,
} from '@mysten/sui/graphql';
import { RpcError, SuiGrpcClient } from '@mysten/sui/grpc';
import {
	fromBase64,
	normalizeStructTag,
	normalizeSuiAddress,
} from '@mysten/sui/utils';

import { db } from '../db';
import { SUI_GRAPHQL_URL, SUI_RPC_URL } from '../db/env';
import {
	aliasChangesApplied,
	aliasChangesStored,
	indexerConnects,
	indexerLastChange,
} from '../metrics';
import { isAccount } from '../services/accounts.service';
import {
	applyAliasSet,
	mirrorAliasSet,
} from '../services/aliases.service';
import {
	dropIndexerState,
	readIndexerState,
} from '../services/indexer-state.service';
import {
	findOwnSettlement,
	recordOnChainOutcome,
} from '../services/onchain-outcomes.service';
import { type SuiNetwork } from '../utils/client';
import {
	checkChain,
	IndexerStop,
	markStored,
	messageOf,
	needsRefill,
	readFrames,
	readNodeTip,
	runIndexer,
	saveFrame,
	setState,
	toStop,
	withDeadline,
	type Attempt,
	type IndexerOptions,
} from './indexer';

const KIND = 'alias';

// A frame that comes sooner may have been buffered.
const MIN_FRAME_WAIT_MS = 100;
// A pass that took longer is followed by another.
const MAX_LAST_PASS_MS = 5_000;
// More object keys do not fit in one GraphQL query.
const FILL_BATCH_SIZE = 40;

const ADDRESS_ALIASES_TYPE = normalizeStructTag(
	'0x2::address_alias::AddressAliases',
);

const unreadable = (digest: string, reason: string) =>
	new IndexerStop(
		'unreadable_transaction',
		`transaction ${digest}: ${reason}`,
	);

const INCLUDE = {
	effects: true,
	objectTypes: true,
} as const;

type AliasTransaction = SuiClientTypes.TransactionResult<
	typeof INCLUDE
>;

const FRAMES = {
	progress: true,
	completion: true,
} as const;

type Frame = SuiClientTypes.StreamTransactionFrame<
	typeof INCLUDE,
	typeof FRAMES
>;

const streamAliasTransactions = (
	client: SuiGrpcClient | SuiGraphQLClient,
	options: Omit<SuiClientTypes.StreamOptions, 'frames'>,
): AsyncGenerator<Frame> =>
	client.core.streamTransactions({
		...options,
		filter: { function: '0x2::address_alias' },
		include: INCLUDE,
		frames: FRAMES,
	});

// The sender's alias object, as a transaction wrote it.
type WrittenObject = {
	digest: string;
	objectId: string;
	version: string;
};

// The contents of each object, in order.
type ContentsReader = (
	objects: WrittenObject[],
) => Promise<(Uint8Array | undefined)[]>;

const contentsFromNode =
	(
		client: SuiGrpcClient,
		signal: AbortSignal,
	): ContentsReader =>
	(objects) =>
		Promise.all(
			objects.map(async ({ objectId, version }) => {
				const { object } = await client.ledgerService
					.getObject(
						{
							objectId,
							version: BigInt(version),
							readMask: {
								paths: ['object_id', 'version', 'contents'],
							},
						},
						{ abort: withDeadline(signal) },
					)
					.response.catch((error: unknown) => {
						// The stream came from another replica.
						throw error instanceof RpcError &&
							error.code === 'NOT_FOUND'
							? new IndexerStop('unavailable', error)
							: error;
					});
				return object?.contents?.value;
			}),
		);

const OBJECT_CONTENTS_QUERY = `query ($keys: [ObjectKey!]!) {
	multiGetObjects(keys: $keys) { asMoveObject { contents { bcs } } }
}`;

type ObjectContents = {
	multiGetObjects: ({
		asMoveObject: {
			contents: { bcs: string } | null;
		} | null;
	} | null)[];
};

const contentsFromGraphQL =
	(
		client: SuiGraphQLClient,
		signal: AbortSignal,
	): ContentsReader =>
	async (objects) => {
		const { data, errors } =
			await client.query<ObjectContents>({
				query: OBJECT_CONTENTS_QUERY,
				variables: {
					keys: objects.map(({ objectId, version }) => ({
						address: objectId,
						version: Number(version),
					})),
				},
				signal: withDeadline(signal),
			});
		if (errors || !data)
			throw new SuiGraphQLRequestError(
				errors?.map(({ message }) => message).join(', ') ??
					'GraphQL response has no data',
				{ reason: 'ServerError' },
			);
		return data.multiGetObjects.map((object) => {
			const bcs = object?.asMoveObject?.contents?.bcs;
			return bcs === undefined
				? undefined
				: fromBase64(bcs);
		});
	};

// The checkpoint's time.
const timeOf = (result: AliasTransaction) => {
	const { digest, timestampMs } =
		result.Transaction ?? result.FailedTransaction;
	if (timestampMs === null)
		throw new IndexerStop(
			'stream_error',
			`transaction ${digest} came without its time`,
		);
	return new Date(timestampMs);
};

// Null when a failed transaction did not write it.
const writtenAliasObject = (
	result: AliasTransaction,
): WrittenObject | null => {
	const { digest, sender, effects, objectTypes } =
		result.Transaction ?? result.FailedTransaction;
	const objectId = deriveAliasesObjectId(sender);
	const version = effects.changedObjects.find(
		(object) => object.objectId === objectId,
	)?.outputVersion;
	if (result.Transaction) {
		const other = Object.entries(objectTypes).find(
			([id, type]) =>
				type === ADDRESS_ALIASES_TYPE && id !== objectId,
		);
		if (other)
			throw unreadable(
				digest,
				`it wrote the alias object ${other[0]}, not the sender’s`,
			);
		if (!version)
			throw unreadable(
				digest,
				'it did not write the sender’s alias object',
			);
	}
	return version ? { digest, objectId, version } : null;
};

const aliasSetFromContents = (
	{ digest, objectId, version }: WrittenObject,
	contents: Uint8Array | undefined,
): AliasSet => {
	if (!contents)
		throw unreadable(
			digest,
			'its alias object is missing from the response',
		);
	try {
		const { id, aliases } =
			AddressAliasesBcs.parse(contents);
		if (id === objectId)
			return {
				exists: true,
				objectId,
				version,
				previousTransaction: digest,
				aliases: aliases.contents,
			};
	} catch {
		// As for another object's contents.
	}
	throw unreadable(
		digest,
		'its alias object does not decode',
	);
};

// Settles the transaction's own proposal and mirrors the alias set it left, if it wrote one.
const recordTransaction = async (
	network: SuiNetwork,
	result: AliasTransaction,
	set: AliasSet | null,
) => {
	const tx = result.Transaction ?? result.FailedTransaction;
	const sender = normalizeSuiAddress(tx.sender);
	const changedAt = timeOf(result);
	if (set)
		indexerLastChange.set(
			{ kind: KIND, network },
			changedAt.getTime() / 1000,
		);

	if (!(await isAccount(sender))) {
		if (
			set &&
			(await mirrorAliasSet(
				sender,
				network,
				set,
				changedAt,
			))
		)
			aliasChangesStored.inc({ network });
		return;
	}
	const settlement = await findOwnSettlement(
		network,
		result,
	);
	if (set) {
		const refreshed = await applyAliasSet(
			sender,
			network,
			set,
			changedAt,
			settlement ? [settlement] : [],
		);
		if (refreshed.outcome === 'updated') {
			aliasChangesStored.inc({ network });
			aliasChangesApplied.inc({ network });
		}
		if (refreshed.outcome === 'failed')
			throw new IndexerStop(
				'apply_failed',
				new Error(
					`transaction ${tx.digest}: ${messageOf(refreshed.error)}`,
					{ cause: refreshed.error },
				),
			);
	}
	// Not recorded yet if there is no set, or it was there already.
	if (settlement)
		await recordOnChainOutcome(
			db,
			settlement.proposal,
			settlement.outcome,
		);
};

const recordTransactions = async (
	network: SuiNetwork,
	results: AliasTransaction[],
	readContents: ContentsReader,
) => {
	const objects = results.map(writtenAliasObject);
	const written = objects.filter(
		(object) => object !== null,
	);
	const contents =
		written.length > 0 ? await readContents(written) : [];
	const sets = new Map(
		written.map((object, i) => [
			object.digest,
			aliasSetFromContents(object, contents[i]),
		]),
	);
	for (const result of results) {
		const { digest } =
			result.Transaction ?? result.FailedTransaction;
		await recordTransaction(
			network,
			result,
			sets.get(digest) ?? null,
		);
	}
};

// Reads the history before `checkpoint` from GraphQL, which keeps all of it.
const fill = async (
	attempt: Attempt,
	url: string,
	checkpoint: bigint,
) => {
	const { indexer, signal } = attempt;
	const { network } = indexer;
	const client = new SuiGraphQLClient({ network, url });
	const { chainIdentifier } =
		await client.core.getChainIdentifier({
			signal: withDeadline(signal),
		});
	checkChain(indexer, chainIdentifier);
	const readContents = contentsFromGraphQL(client, signal);
	let batch: AliasTransaction[] = [];
	const recordBatch = async () => {
		await recordTransactions(network, batch, readContents);
		batch = [];
		markStored(indexer);
	};
	await readFrames(
		attempt,
		(options) =>
			streamAliasTransactions(client, {
				start: { checkpoint: 0 },
				end: { checkpoint },
				...options,
			}),
		true,
		async (frame) => {
			if (frame.$kind !== 'Transaction') return;
			batch.push(frame.transaction);
			if (batch.length === FILL_BATCH_SIZE)
				await recordBatch();
		},
	);
	await recordBatch();
};

// Says which server failed; a failed write is not its fault.
const graphqlStop = (error: unknown) => {
	const stop = toStop(error);
	return stop.reason === 'database' ||
		stop.reason === 'apply_failed'
		? stop
		: new IndexerStop(
				stop.reason,
				`GraphQL: ${stop.message}`,
			);
};

const earlier = (a: Date, b: Date) => (a < b ? a : b);

const followFrom = async (attempt: Attempt) => {
	const { indexer, signal } = attempt;
	const { network } = indexer;
	let token = (await readIndexerState(indexer))
		?.resumeToken;

	const client = new SuiGrpcClient({
		network,
		baseUrl: SUI_RPC_URL[network],
	});
	let tip = await readNodeTip(attempt, client);
	indexerConnects.inc({ kind: KIND, network });
	const readContents = contentsFromNode(client, signal);
	const recordFrame = async (frame: Frame) => {
		if (frame.$kind === 'Transaction')
			await recordTransactions(
				network,
				[frame.transaction],
				readContents,
			);
	};

	let firstCheckpoint = 0n;
	const graphqlUrl = SUI_GRAPHQL_URL[network];
	if (!token) {
		// Reading the same node again hardly helps, so it is not shown each time.
		if (
			graphqlUrl ||
			indexer.state !== 'history_unavailable'
		)
			setState(indexer, 'filling');
		if (graphqlUrl) {
			firstCheckpoint = tip.checkpoint;
			await fill(
				attempt,
				graphqlUrl,
				firstCheckpoint,
			).catch((error) => {
				throw graphqlStop(error);
			});
		}
	}
	if (token || graphqlUrl) setState(indexer, 'catching_up');

	const catchUp = async () => {
		// A token past the tip leaves nothing to read, and proves nothing.
		let read = false;
		await readFrames(
			attempt,
			(options) =>
				streamAliasTransactions(client, {
					start: token
						? { resumeToken: token }
						: { checkpoint: firstCheckpoint },
					// Not read to the tip of a replica that may be behind.
					end: { checkpoint: tip.checkpoint + 1n },
					...options,
				}),
			true,
			async (frame) => {
				await recordFrame(frame);
				token = frame.resumeToken ?? token;
				if (token)
					await saveFrame(
						indexer,
						token,
						frame.$kind === 'Complete' && read
							? earlier(tip.readAt, tip.at)
							: undefined,
					);
				read = true;
			},
		);
	};
	await catchUp();
	// The follow starts with what came during the last pass, so that must be little.
	while (
		Date.now() - tip.readAt.getTime() >=
		MAX_LAST_PASS_MS
	) {
		tip = await readNodeTip(attempt, client);
		await catchUp();
	}
	if (!token)
		throw new IndexerStop(
			'stream_error',
			'the node sent no resume token',
		);

	const resumeToken = token;
	await readFrames(
		attempt,
		(options) =>
			streamAliasTransactions(client, {
				start: { resumeToken },
				...options,
			}),
		// A frame after a reconnect could be older than its wait.
		false,
		async (frame, askedAt) => {
			const waited =
				Date.now() - askedAt.getTime() >= MIN_FRAME_WAIT_MS;
			await recordFrame(frame);
			if (frame.$kind === 'Complete') return;
			await saveFrame(
				indexer,
				frame.resumeToken,
				frame.$kind === 'Transaction'
					? // Newer changes may still be unread.
						earlier(askedAt, timeOf(frame.transaction))
					: waited
						? askedAt
						: undefined,
			);
			attempt.followed = true;
			setState(indexer, 'following');
		},
	);
};

// Runs until `signal` aborts.
export const indexAliases = (
	network: SuiNetwork,
	signal: AbortSignal,
	options?: IndexerOptions,
) => {
	aliasChangesStored.inc({ network }, 0);
	aliasChangesApplied.inc({ network }, 0);
	return runIndexer(
		{ kind: KIND, network },
		signal,
		(attempt) =>
			followFrom(attempt).catch(async (error: unknown) => {
				if (needsRefill(error))
					await dropIndexerState(attempt.indexer);
				throw error;
			}),
		options,
	);
};
