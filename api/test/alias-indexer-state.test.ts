// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// What requests take from the indexer, and what it shows of itself. The steps share one indexer and run in order.

import { once } from 'node:events';
import {
	connect,
	createServer,
	type AddressInfo,
	type Socket,
} from 'node:net';
import { resolve } from 'node:path';
import { buildAdd, buildEnable } from '@mysten/sagat';
import { bcs } from '@mysten/sui/bcs';
import { fromBase64, toBase64 } from '@mysten/sui/utils';
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';
import { inArray, sql } from 'drizzle-orm';

import { LIMITS } from '../src/constants/limits';
import { db } from '../src/db';
import { SUI_RPC_URL } from '../src/db/env';
import {
	SchemaAccountAliases,
	SchemaAccountAliasState,
	SchemaIndexerState,
} from '../src/db/schema';
import { lockAccount } from '../src/db/transaction';
import { indexerHealth } from '../src/indexer/indexer';
import {
	aliasReads,
	aliasStaleRefreshes,
	indexerConnects,
	indexerStops,
} from '../src/metrics';
import { ALIAS_STATE_MAX_AGE_MS } from '../src/services/aliases.service';
import {
	dropIndexerState,
	listIndexerStates,
	readIndexerState,
	saveIndexerState,
} from '../src/services/indexer-state.service';
import {
	ApiTestFramework,
	newUser,
	type TestSession,
} from './framework/api-test-framework';
import {
	ageAliasState,
	aliasStateOf,
	mirrorOf,
} from './setup/acting-sets';
import {
	aliasEventsOf,
	createEnabledAccount,
	createStranger,
	indexerNow,
	KEY,
	startIndexer,
	storedState,
	until,
	untilApplied,
	untilCovered,
	untilState,
	type TestIndexer,
} from './setup/alias-indexer';
import {
	multisigSigner,
	send,
	type Signer,
} from './setup/localnet-transactions';
import { metricValue } from './setup/rpc-calls';
import {
	createTestApp,
	setupSharedTestEnvironment,
	testDatabaseUrl,
} from './setup/shared-test-setup';
import {
	fundAddress,
	getLocalClient,
} from './setup/sui-network';

setupSharedTestEnvironment();
setDefaultTimeout(60_000);

let app: Awaited<ReturnType<typeof createTestApp>>;
let framework: ApiTestFramework;
let indexer: TestIndexer;

beforeAll(async () => {
	app = await createTestApp();
	framework = new ApiTestFramework(app);
	indexer = startIndexer();
	await untilState('following');
});

afterAll(() => indexer?.stop());

const addAlias = (
	account: string,
	signer: Signer,
	alias: string,
) =>
	send(account, signer, (tx) =>
		buildAdd(tx, { account, alias }),
	);

// The sets besides its own that the account's page shows.
const addedSets = async (
	session: TestSession,
	account: string,
) =>
	(
		await session.v1.getAccount(account, 'localnet')
	).signerSets
		.map(({ address }) => address)
		.filter((address) => address !== account);

const counted = async (
	metric: Parameters<typeof metricValue>[0],
	labels: Record<string, string>,
) =>
	(await metricValue(metric, {
		network: 'localnet',
		...labels,
	})) ?? 0;

// What `request` answers, with the chain reads it made and how its stale accounts were refreshed.
const counting = async <T>(request: () => Promise<T>) => {
	const counts = () =>
		Promise.all([
			counted(aliasReads, { status: 'success' }),
			counted(aliasStaleRefreshes, { outcome: 'skipped' }),
			counted(aliasStaleRefreshes, {
				outcome: 'not_covered',
			}),
		]);
	const before = await counts();
	const answer = await request();
	const [reads, skipped, notCovered] = (await counts()).map(
		(count, i) => count - before[i],
	);
	return { answer, reads, skipped, notCovered };
};

const SKIPPED = { reads: 0, skipped: 1, notCovered: 0 };
const READ = { reads: 1, skipped: 0, notCovered: 1 };

const coverThrough = (ageMs: number) =>
	db.update(SchemaIndexerState).set({
		coveredThrough: new Date(Date.now() - ageMs),
	});

const stopsFor = (reason: string) =>
	counted(indexerStops, { kind: 'alias', reason });

describe('requests', () => {
	let session: TestSession;
	let account: string;
	let signer: Signer;

	beforeAll(async () => {
		({ session, account, signer } =
			await createEnabledAccount(framework));
	});

	test('while current, a stale mirror is served without a chain read', async () => {
		const alias = newUser().address;
		const digest = await addAlias(account, signer, alias);
		await untilApplied(account, digest);
		await ageAliasState(account, 'localnet');

		expect(
			await counting(() => addedSets(session, account)),
		).toEqual({ answer: [alias], ...SKIPPED });
	});

	test('with the indexer stopped, the chain is read again once what it covered is over 60 seconds old', async () => {
		await indexer.stop();
		const alias = newUser().address;
		await addAlias(account, signer, alias);
		const request = async () => {
			await ageAliasState(account, 'localnet');
			const { answer, ...counts } = await counting(() =>
				addedSets(session, account),
			);
			return { sees: answer.includes(alias), ...counts };
		};

		await coverThrough(ALIAS_STATE_MAX_AGE_MS - 5_000);
		expect(await request()).toEqual({
			sees: false,
			...SKIPPED,
		});

		await coverThrough(-5_000);
		expect(await request()).toEqual({
			sees: true,
			...READ,
		});

		await coverThrough(ALIAS_STATE_MAX_AGE_MS + 1_000);
		expect(await request()).toEqual({
			sees: true,
			...READ,
		});

		indexer = startIndexer();
		await untilCovered();
		expect(await request()).toEqual({
			sees: true,
			...SKIPPED,
		});
	});

	test('with the indexer of another network current, the chain is read', async () => {
		await indexer.stop();
		const devnet = {
			kind: 'alias',
			network: 'devnet',
		} as const;
		try {
			await dropIndexerState(KEY);
			await saveIndexerState(devnet, {
				resumeToken: 'a token',
				coveredThrough: new Date(),
			});
			await ageAliasState(account, 'localnet');

			const { answer, ...counts } = await counting(() =>
				addedSets(session, account),
			);

			expect(counts).toEqual(READ);
		} finally {
			await dropIndexerState(devnet);
			indexer = startIndexer();
		}
		await untilState('following');
		await untilCovered();
	});

	test('an account registered while current has the sets that act for it, without a chain read and with no event', async () => {
		const users = [newUser(), newUser()];
		const signer = multisigSigner(
			'account',
			users.map((user) => user.keypair),
			2,
		);
		const account = signer.address;
		await fundAddress(account);
		const aliases = [newUser().address, newUser().address];
		await send(account, signer, buildEnable);
		await addAlias(account, signer, aliases[0]);
		const last = await addAlias(
			account,
			signer,
			aliases[1],
		);
		await untilApplied(account, last);
		await ageAliasState(account, 'localnet');
		const session = await framework.connectedSession(
			...users,
		);

		const { answer, ...counts } = await counting(
			async () => {
				await session.createMultisig(users, 2);
				return addedSets(session, account);
			},
		);

		expect(counts).toEqual(SKIPPED);
		expect(answer.sort()).toEqual([...aliases].sort());
		expect(await aliasEventsOf(account)).toEqual([]);
	});

	test('an account registered while current that never enabled aliases is recorded so, without a chain read', async () => {
		const { session, multisig } =
			await framework.createVerifiedMultisig(2, 2);
		await db
			.delete(SchemaAccountAliasState)
			.where(aliasStateOf(multisig.address, 'localnet'));
		const asked = new Date();

		const { answer, ...counts } = await counting(() =>
			session.v1.getAccount(multisig.address, 'localnet'),
		);

		expect(counts).toEqual(SKIPPED);
		expect(answer).toMatchObject({
			signerChangesEnabled: false,
			signerSetsStale: false,
		});
		const { state } = await mirrorOf(multisig.address);
		expect(state).toMatchObject({
			exists: false,
			observedVersion: null,
		});
		// No newer than what was covered.
		expect(state.observedAt.getTime()).toBeLessThan(
			asked.getTime(),
		);
	});

	test('accounts with no mirrored state are listed while current, without a chain read', async () => {
		const users = [newUser(), newUser()];
		const session = await framework.connectedSession(
			...users,
		);
		const accounts = [];
		for (const threshold of [1, 2])
			accounts.push(
				(await session.createMultisig(users, threshold))
					.address,
			);
		accounts.push(
			(
				await session.createMultisig(
					[users[0], newUser()],
					1,
				)
			).address,
		);
		for (const account of accounts)
			await db
				.delete(SchemaAccountAliasState)
				.where(aliasStateOf(account, 'localnet'));

		const { answer, ...counts } = await counting(() =>
			session.v1.getAccounts('localnet'),
		);

		expect(counts).toEqual({ ...SKIPPED, skipped: 3 });
		expect(
			answer.accounts.map(({ address }) => address).sort(),
		).toEqual(accounts.sort());
		for (const account of accounts)
			expect((await mirrorOf(account)).state).toMatchObject(
				{
					exists: false,
				},
			);
	});

	test('a catch-up that is not finished does not spare the chain read', async () => {
		const [a, b, c] = [
			await createEnabledAccount(framework),
			await createEnabledAccount(framework),
			await createEnabledAccount(framework),
		];
		await untilApplied(c.account, c.enabled);
		await indexer.stop();
		await coverThrough(2 * ALIAS_STATE_MAX_AGE_MS);
		const change = (of: typeof a, alias: string) =>
			addAlias(of.account, of.signer, alias);
		const alias = newUser().address;
		const digest = await change(b, newUser().address);

		await db.transaction(async (tx) => {
			await lockAccount(tx, a.account);
			await change(a, newUser().address);
			await change(c, alias);
			indexer = startIndexer();
			await untilApplied(b.account, digest);
			await untilState('apply_failed');
			await ageAliasState(c.account, 'localnet');

			expect(
				await counting(() =>
					addedSets(c.session, c.account),
				),
			).toEqual({ answer: [alias], ...READ });
		});
		await untilCovered();
	});
});

describe('the indexer', () => {
	test('follows on one connection past the deadline of a node call', async () => {
		await untilState('following');
		const connects = () =>
			counted(indexerConnects, { kind: 'alias' });
		const before = await connects();
		const { since } = indexerNow();

		await Bun.sleep(LIMITS.nodeCallDeadlineMs + 1_000);
		const { account, enabled } =
			await createEnabledAccount(framework);
		await untilApplied(account, enabled);

		expect(indexerNow().state).toBe('following');
		expect(indexerNow().since).toEqual(since);
		expect(await connects()).toBe(before);
		// Each frame counts as movement.
		expect(
			indexerHealth(Date.now() + 5 * 60_000 - 3_000).status,
		).toBe('ok');
	});

	test('its health is ok while it follows, and stuck when it has not moved for long', () => {
		expect(indexerHealth().status).toBe('ok');
		expect(
			indexerHealth(Date.now() + 10 * 60_000).status,
		).toBe('stuck');
	});

	test('a connection cut while it follows is made again, and nothing is missed', async () => {
		const { account, signer, enabled } =
			await createEnabledAccount(framework);
		await untilApplied(account, enabled);
		await indexer.stop();
		const direct = SUI_RPC_URL.localnet;
		const proxy = await startProxy(direct);
		SUI_RPC_URL.localnet = proxy.url;
		try {
			indexer = startIndexer();
			await untilState('following');
			const { since } = indexerNow();
			const before = await stopsFor('unavailable');

			proxy.cut();
			const alias = newUser().address;
			const digest = await addAlias(account, signer, alias);
			await untilApplied(account, digest);

			expect(await aliasEventsOf(account)).toEqual([
				{ action: 'alias.added', subject: alias, digest },
			]);
			expect(await stopsFor('unavailable')).toBe(
				before + 1,
			);
			expect(indexerNow().state).toBe('following');
			expect(indexerNow().since).toEqual(since);
		} finally {
			await indexer.stop();
			SUI_RPC_URL.localnet = direct;
			proxy.close();
			indexer = startIndexer();
		}
	});

	test('a node whose newest checkpoint is too old is not followed', async () => {
		await indexer.stop();
		await dropIndexerState(KEY);

		indexer = startIndexer({ maxNodeTipAgeMs: -1 });
		try {
			await untilState('node_behind');
			expect(await readIndexerState(KEY)).toBeUndefined();
		} finally {
			await indexer.stop();
			indexer = startIndexer();
		}
		await untilState('following');
	});

	test('a saved token past the node’s newest checkpoint covers nothing', async () => {
		await indexer.stop();
		await coverThrough(2 * ALIAS_STATE_MAX_AGE_MS);
		const saved = await storedState();
		const { response } =
			await getLocalClient().ledgerService.getServiceInfo(
				{},
			);
		await saveIndexerState(KEY, {
			resumeToken: tokenAt(
				saved.resumeToken,
				response.checkpointHeight! + 1_000_000n,
			),
		});

		indexer = startIndexer({ silenceLimitMs: 2_000 });
		try {
			await untilState('silent');
			expect((await storedState()).coveredThrough).toEqual(
				saved.coveredThrough,
			);
		} finally {
			await indexer.stop();
			await saveIndexerState(KEY, {
				resumeToken: saved.resumeToken,
			});
			indexer = startIndexer();
		}
		await untilCovered();
	});

	test('a node that falls silent stops it', async () => {
		const before = await stopsFor('silent');
		await indexer.stop();

		indexer = startIndexer({ silenceLimitMs: 1 });
		await untilState('silent');
		await indexer.stop();

		expect(await stopsFor('silent')).toBeGreaterThan(
			before,
		);
		indexer = startIndexer();
	});

	test('a failing database stops it, and a change made meanwhile is applied once the database is back', async () => {
		const { account, signer } =
			await createEnabledAccount(framework);
		const before = await stopsFor('database');
		await db.execute(
			sql`ALTER TABLE indexer_state RENAME TO indexer_state_away`,
		);
		const alias = newUser().address;
		const digest = await addAlias(account, signer, alias);
		try {
			await untilState('database');
			expect(indexerHealth().status).toBe('stalled');
			expect(await stopsFor('database')).toBeGreaterThan(
				before,
			);
		} finally {
			await db.execute(
				sql`ALTER TABLE indexer_state_away RENAME TO indexer_state`,
			);
		}
		await untilApplied(account, digest);

		expect(await aliasEventsOf(account)).toEqual([
			{ action: 'alias.added', subject: alias, digest },
		]);
	});

	test('a token it cannot read is dropped, and it fills again', async () => {
		const stranger = await createStranger();
		const { account, signer, enabled } =
			await createEnabledAccount(framework);
		await untilApplied(account, enabled);
		await indexer.stop();
		const before = await stopsFor('token_refused');
		// Only a fill from the start of the chain mirrors it again.
		await db
			.delete(SchemaAccountAliasState)
			.where(aliasStateOf(stranger.address, 'localnet'));
		await saveIndexerState(KEY, {
			resumeToken: 'not a token',
		});

		indexer = startIndexer();
		await untilState('following');
		await untilCovered();

		expect(await stopsFor('token_refused')).toBe(
			before + 1,
		);
		expect(
			(await mirrorOf(stranger.address)).state,
		).toMatchObject({ exists: true });
		const digest = await addAlias(
			account,
			signer,
			newUser().address,
		);
		await untilApplied(account, digest);
	});

	test('a token of another stream makes it start over, with no event recorded twice', async () => {
		const stranger = await createStranger();
		const { account, signer } =
			await createEnabledAccount(framework);
		const alias = newUser().address;
		const digest = await addAlias(account, signer, alias);
		await untilApplied(account, digest);
		await indexer.stop();
		const before = await stopsFor('token_refused');
		// Only a fill from the start of the chain mirrors it again.
		await db
			.delete(SchemaAccountAliasState)
			.where(aliasStateOf(stranger.address, 'localnet'));
		const [frame] = await Array.fromAsync(
			getLocalClient().core.streamTransactions({
				start: { checkpoint: 0 },
				end: { checkpoint: 1 },
				frames: { completion: true },
			}),
		);
		await saveIndexerState(KEY, {
			resumeToken: frame.resumeToken!,
		});

		indexer = startIndexer();
		await until(
			'it has started over',
			async () =>
				(await stopsFor('token_refused')) === before + 1,
		);
		const next = newUser().address;
		const nextDigest = await addAlias(
			account,
			signer,
			next,
		);
		await untilApplied(account, nextDigest);

		expect(
			(await mirrorOf(stranger.address)).state,
		).toMatchObject({ exists: true });
		expect(await aliasEventsOf(account)).toEqual([
			{ action: 'alias.added', subject: alias, digest },
			{
				action: 'alias.added',
				subject: next,
				digest: nextDigest,
			},
		]);
	});

	test('once it stops, the API’s metrics keep showing the time it covered', async () => {
		await indexer.stop();
		// Too old for any request to count on.
		await coverThrough(10 * ALIAS_STATE_MAX_AGE_MS);
		const { coveredThrough } = await storedState();

		const metrics = await (
			await app.request('/metrics')
		).text();

		expect(metrics).toContain(
			`indexer_covered_through_timestamp_seconds{kind="alias",network="localnet"} ${coveredThrough!.getTime() / 1000}\n`,
		);
	});
});

// Passes through to the node.
const startProxy = async (nodeUrl: string) => {
	const { hostname, port } = new URL(nodeUrl);
	const sockets = new Set<Socket>();
	const server = createServer((client) => {
		const node = connect(Number(port), hostname);
		for (const [socket, other] of [
			[client, node],
			[node, client],
		]) {
			sockets.add(socket);
			socket.on('error', () => {});
			socket.on('close', () => {
				sockets.delete(socket);
				other.destroy();
			});
			socket.pipe(other);
		}
	}).listen(0, '127.0.0.1');
	await once(server, 'listening');
	const cut = () => {
		for (const socket of sockets) socket.destroy();
	};
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		cut,
		close: () => {
			server.close();
			cut();
		},
	};
};

// The token of the same stream just before `checkpoint`, in the SDK's format.
const tokenAt = (token: string, checkpoint: bigint) => {
	const [prefix, data] = token.split(':');
	const bytes = fromBase64(data);
	// Version, transport, family, chain, filter hash and order.
	const stream = bytes.slice(0, 3 + 1 + bytes[3] + 32 + 1);
	// A boundary with a checkpoint, and nothing else.
	const position = [
		1,
		0,
		1,
		...bcs.u64().serialize(checkpoint).toBytes(),
		...[0, 0, 0, 0],
	];
	return `${prefix}:${toBase64(new Uint8Array([...stream, ...position]))}`;
};

const freePort = async () => {
	const server = createServer().listen(0);
	const { port } = server.address() as AddressInfo;
	await new Promise((done) => server.close(done));
	return port;
};

// The indexer process, while `use` runs; its exit code after SIGTERM.
const withProcess = async (
	env: Record<string, string>,
	use: (url: string) => Promise<void>,
) => {
	const port = await freePort();
	const child = Bun.spawn(
		[process.execPath, 'run', 'src/indexer/index.ts'],
		{
			cwd: resolve(import.meta.dir, '..'),
			env: {
				...process.env,
				PORT: String(port),
				DATABASE_URL: testDatabaseUrl(),
				// Only the API needs these.
				JWT_SECRET: '',
				CORS_ALLOWED_ORIGINS: '',
				...env,
			},
			stdout: 'ignore',
			stderr: 'inherit',
		},
	);
	try {
		await use(`http://127.0.0.1:${port}`);
		child.kill('SIGTERM');
		return await Promise.race([
			child.exited,
			Bun.sleep(15_000).then(() => 'still running'),
		]);
	} finally {
		child.kill('SIGKILL');
		await child.exited;
	}
};

const untilStates = (
	url: string,
	states: Record<string, string>,
) =>
	until(
		`the states are ${JSON.stringify(states)}`,
		async () => {
			const response = await fetch(`${url}/health`).catch(
				() => null,
			);
			if (!response) return false;
			const { alias } = (await response.json()).indexers;
			return Object.entries(states).every(
				([network, state]) =>
					alias[network].state === state,
			);
		},
	);

test('the indexer process answers for each network, and exits cleanly when asked to', async () => {
	const states = {
		localnet: 'following',
		devnet: 'unavailable',
	};
	const exitCode = await withProcess(
		{
			SUPPORTED_NETWORKS: 'localnet,devnet',
			SUI_RPC_URL_devnet: 'http://127.0.0.1:1',
		},
		async (url) => {
			await untilStates(url, states);

			// A restart would not help.
			const response = await fetch(`${url}/health`);
			expect(response.status).toBe(200);
			expect((await response.json()).status).toBe(
				'stalled',
			);
			const metrics = await (
				await fetch(`${url}/metrics`)
			).text();
			for (const [network, state] of Object.entries(states))
				expect(metrics).toContain(
					`indexer_state{kind="alias",network="${network}",state="${state}"} 1\n`,
				);
			expect(metrics).toContain(
				'indexer_stops_total{kind="alias",network="devnet",reason="unavailable"}',
			);
		},
	);

	expect(exitCode).toBe(0);
});

test('a node of another chain stops it before it reads, drops or writes anything', async () => {
	// A token that fits the node, so only the chain is wrong.
	const { resumeToken } = await storedState();
	const testnet = {
		kind: 'alias',
		network: 'testnet',
	} as const;
	await saveIndexerState(testnet, { resumeToken });
	const before = await listIndexerStates();

	await withProcess(
		{
			SUPPORTED_NETWORKS: 'testnet,mainnet',
			SUI_RPC_URL_testnet: SUI_RPC_URL.localnet,
			SUI_RPC_URL_mainnet: SUI_RPC_URL.localnet,
			// Never the public ones.
			SUI_GRAPHQL_URL_testnet: 'http://127.0.0.1:1',
			SUI_GRAPHQL_URL_mainnet: 'http://127.0.0.1:1',
		},
		(url) =>
			untilStates(url, {
				testnet: 'wrong_network',
				mainnet: 'wrong_network',
			}),
	);

	expect(await listIndexerStates()).toEqual(before);
	const networks = ['testnet', 'mainnet'];
	for (const table of [
		SchemaAccountAliasState,
		SchemaAccountAliases,
	])
		expect(
			await db
				.select()
				.from(table)
				.where(inArray(table.network, networks)),
		).toEqual([]);
});
