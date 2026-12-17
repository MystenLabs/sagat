// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { afterAll, beforeAll, mock } from 'bun:test';

import './no-startup-migrations';

import { app } from '../../src/index.js';
import { isNetworkRunning } from './sui-network';
import {
	clearTestData,
	setupTestDatabase,
	teardownTestDatabase,
	type TestDatabase,
} from './test-db';

let testDb: TestDatabase | undefined;

export const setupSharedTestEnvironment = () => {
	beforeAll(async () => {
		if (!(await isNetworkRunning()))
			throw new Error(
				'Local Sui network not running. Start it with: sh ../e2e/start-localnet.sh 9000 9123',
			);

		testDb = await setupTestDatabase();
		const { db } = testDb;
		mock.module('../../src/db', () => ({ db }));
	});

	afterAll(async () => {
		if (testDb) await teardownTestDatabase(testDb);
	});
};

const requireTestDb = () => {
	if (!testDb)
		throw new Error(
			'Call setupSharedTestEnvironment() first.',
		);
	return testDb;
};

// The app, with an empty database.
export const createTestApp = async () => {
	await clearTestData(requireTestDb().db);
	return app;
};

export const testDatabaseUrl = () => requireTestDb().url;
