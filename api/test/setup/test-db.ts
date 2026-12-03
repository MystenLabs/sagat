// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

import * as schema from '../../src/db/schema';

const CONNECTION_STRING =
	process.env.TEST_DATABASE_URL ||
	'postgresql://localhost:5432/postgres';

// Counts the statements run on the test database.
let statements = 0;
const counter = {
	logQuery: () => {
		statements++;
	},
};
export const queryCount = () => statements;

export type TestDatabase = Awaited<
	ReturnType<typeof setupTestDatabase>
>;

export async function setupTestDatabase() {
	const dbName = `test_${Date.now()}_${Math.random().toString(36).substring(7)}`;

	// Create test database
	const adminPool = new Pool({
		connectionString: CONNECTION_STRING,
	});
	await adminPool.query(`CREATE DATABASE ${dbName}`);
	await adminPool.end();

	// Get the connection string without the DB (from env)
	const connectionWithoutDb = CONNECTION_STRING.split('/')
		.slice(0, -1)
		.join('/');
	const url = `${connectionWithoutDb}/${dbName}`;

	// Connect and migrate
	const pool = new Pool({ connectionString: url });
	const db = drizzle(pool, { schema, logger: counter });
	await migrate(db, { migrationsFolder: './drizzle' });

	return { db, dbName, pool, url };
}

export async function teardownTestDatabase({
	dbName,
	pool,
}: TestDatabase) {
	await pool.end();

	const adminPool = new Pool({
		connectionString: CONNECTION_STRING,
	});
	await adminPool.query(
		`DROP DATABASE IF EXISTS ${dbName}`,
	);
	await adminPool.end();
}

export async function clearTestData(
	db: TestDatabase['db'],
) {
	await db.delete(schema.SchemaAccountEvents);
	await db.delete(schema.SchemaAccountProposers);
	await db.delete(schema.SchemaProposalSignatures);
	await db.delete(schema.SchemaProposals);
	await db.delete(schema.SchemaDappConnections);
	await db.delete(schema.SchemaAccountSignerSets);
	await db.delete(schema.SchemaAccountKeys);
	await db.delete(schema.SchemaAccountAcceptances);
	await db.delete(schema.SchemaAccountAliases);
	await db.delete(schema.SchemaAccountAliasState);
	await db.delete(schema.SchemaSignerSetMembers);
	await db.delete(schema.SchemaSignerSets);
	await db.delete(schema.SchemaAccounts);
	await db.delete(schema.SchemaAddresses);
}

// `pg_stat_activity` is cached per transaction, so this must not run in the one
// holding the lock.
export const untilBackendsWaitOnALock = async (
	db: Pick<TestDatabase['db'], 'execute'>,
	count = 1,
) => {
	for (let attempt = 0; attempt < 400; attempt++) {
		const { rows } = await db.execute(sql`
			SELECT 1 FROM pg_stat_activity
			WHERE datname = current_database()
				AND wait_event_type = 'Lock'`);
		if (rows.length >= count) return;
		await Bun.sleep(25);
	}
	throw new Error(
		`Fewer than ${count} backends are waiting on a lock`,
	);
};
