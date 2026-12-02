// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { Hono, type Context } from 'hono';

import { validateNetwork } from '../db/env';
import {
	authMiddleware,
	type AuthEnv,
} from '../services/auth.service';
import {
	createDappConnection,
	getProposalExecution,
	listDappConnections,
	revokeDappConnection,
	verifyDappSession,
} from '../services/dapp.service';

/** Routes for apps that use Pods as a web wallet. */
const dappRouter = new Hono();

/** The path apps poll for a proposal's execution. Served to any origin. */
export const DAPP_EXECUTION_PATH =
	/^\/dapp\/proposals\/[^/]+\/execution$/;

// Share pods with an app; answers the app's session token.
dappRouter.post(
	'/connections',
	authMiddleware,
	async (c: Context<AuthEnv>) => {
		const { publicKey, origin, appName, accounts } =
			await c.req.json();
		const { connection, session } =
			await createDappConnection({
				callerKeys: c.get('publicKeys'),
				publicKey,
				origin,
				appName,
				accountAddresses: accounts,
			});
		return c.json({ id: connection.id, session }, 201);
	},
);

// The apps the signed-in keys connected.
dappRouter.get(
	'/connections',
	authMiddleware,
	async (c: Context<AuthEnv>) => {
		const connections = await listDappConnections(
			c.get('publicKeys'),
		);
		return c.json(
			connections.map((connection) => ({
				id: connection.id,
				origin: connection.origin,
				appName: connection.appName,
				publicKey: connection.publicKey,
				accounts: connection.accountAddresses,
				createdAt: connection.createdAt.toISOString(),
				lastUsedAt:
					connection.lastUsedAt?.toISOString() ?? null,
			})),
		);
	},
);

dappRouter.delete(
	'/connections/:id',
	authMiddleware,
	async (c: Context<AuthEnv>) => {
		await revokeDappConnection({
			id: c.req.param('id') ?? '',
			callerKeys: c.get('publicKeys'),
		});
		return c.json({ revoked: true });
	},
);

// Checks an app's session before Pods shows its request. Proposing checks it again.
dappRouter.post('/sessions/verify', async (c) => {
	const { session, origin, address, network } =
		await c.req.json();
	const { connection, account } = await verifyDappSession({
		session,
		origin,
		address,
		network: validateNetwork(network),
	});
	return c.json({
		connectionId: connection.id,
		appName: connection.appName,
		origin: connection.origin,
		publicKey: connection.publicKey,
		account: {
			address: account.address,
			label: account.label ?? null,
		},
	});
});

// Whether a proposal's transaction ran. Public, and readable from any origin.
dappRouter.get('/proposals/:digest/execution', async (c) =>
	c.json(await getProposalExecution(c.req.param('digest'))),
);

export default dappRouter;
