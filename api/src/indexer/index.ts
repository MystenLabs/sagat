// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

/* eslint-disable no-console */

// The indexers, one process for all networks. The API applies the migrations.
import { defaults } from 'pg';

import { SUPPORTED_NETWORKS } from '../db/env';
import { register } from '../metrics';
import { indexAliases } from './aliases';
import { indexerHealth } from './indexer';

const MAX_STOP_MS = 10_000;

// Before the first connection. The server gives up first, so a rollback can run. Not in the API: its migrations wait for a lock.
defaults.statement_timeout = 20_000;
defaults.query_timeout = 30_000;

const exit = () => {
	console.log('Indexer stopped');
	process.exit(0);
};

const stop = new AbortController();
for (const name of ['SIGTERM', 'SIGINT'] as const)
	process.on(name, () => {
		stop.abort();
		// A query may still hang.
		setTimeout(exit, MAX_STOP_MS);
	});

const networks = [...new Set(SUPPORTED_NETWORKS)];
console.log(`Indexing ${networks.join(', ')}`);

// On PORT, 3000 by default.
const server = Bun.serve({
	routes: {
		// 503 only when a restart can help.
		'/health': () => {
			const health = indexerHealth();
			return Response.json(health, {
				status: health.status === 'stuck' ? 503 : 200,
			});
		},
		'/metrics': async () =>
			new Response(await register.metrics(), {
				headers: { 'Content-Type': register.contentType },
			}),
	},
	fetch: () => new Response('Not found', { status: 404 }),
});
await Promise.all(
	networks.map((network) =>
		indexAliases(network, stop.signal),
	),
);
await server.stop(true);
exit();
