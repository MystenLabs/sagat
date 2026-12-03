// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// How far each indexer is on a network.

import { setTimeout as sleep } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import { Gauge } from 'prom-client';

import { db } from '../db';
import {
	SchemaIndexerState,
	type IndexerState,
} from '../db/schema';
import { register } from '../metrics';
import { type SuiNetwork } from '../utils/client';

export type IndexerKey = Pick<IndexerState, 'kind'> & {
	network: SuiNetwork;
};

const indexerOf = ({ kind, network }: IndexerKey) =>
	and(
		eq(SchemaIndexerState.kind, kind),
		eq(SchemaIndexerState.network, network),
	);

export const readIndexerState = async (
	key: IndexerKey,
): Promise<IndexerState | undefined> => {
	const [state] = await db
		.select()
		.from(SchemaIndexerState)
		.where(indexerOf(key));
	return state;
};

export const listIndexerStates = () =>
	db.select().from(SchemaIndexerState);

const COLLECT_TIMEOUT_MS = 2_000;

// Scrapes share one read, so one that hangs holds one connection.
let reading: Promise<IndexerState[]> | undefined;

// Read from the database, so it works while the indexer is down.
export const indexerCoveredThrough = new Gauge({
	name: 'indexer_covered_through_timestamp_seconds',
	help: 'Unix time through which everything an indexer follows is stored',
	labelNames: ['kind', 'network'],
	registers: [register],
	async collect() {
		try {
			reading ??= listIndexerStates().finally(() => {
				reading = undefined;
			});
			const states = await Promise.race([
				reading,
				sleep(COLLECT_TIMEOUT_MS).then(() => {
					throw new Error('The database did not answer');
				}),
			]);
			this.reset();
			for (const {
				kind,
				network,
				coveredThrough,
			} of states)
				if (coveredThrough)
					this.set(
						{ kind, network },
						coveredThrough.getTime() / 1000,
					);
		} catch {
			// The last value stays, and shows its age.
		}
	},
});

// Without `coveredThrough`, the stored one stays.
export const saveIndexerState = async (
	{ kind, network }: IndexerKey,
	state: Pick<IndexerState, 'resumeToken'> & {
		coveredThrough?: Date;
	},
) => {
	await db
		.insert(SchemaIndexerState)
		.values({ kind, network, ...state })
		.onConflictDoUpdate({
			target: [
				SchemaIndexerState.kind,
				SchemaIndexerState.network,
			],
			set: state,
		});
};

// Nothing is covered from here on; the mirror stays.
export const dropIndexerState = async (key: IndexerKey) => {
	await db.delete(SchemaIndexerState).where(indexerOf(key));
};
