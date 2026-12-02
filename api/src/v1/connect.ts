// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createRoute } from '@hono/zod-openapi';
import {
	AppSessionSchema,
	ConnectProposalSchema,
	CreateAppSessionRequestSchema,
	CreatedAppSessionSchema,
	TransactionDigestSchema,
} from '@mysten/sagat/v1';
import { z } from 'zod';

import { SUPPORTED_NETWORKS } from '../db/env';
import {
	createAppSession,
	getConnectProposal,
} from '../services/app-sessions.service';
import {
	authenticated,
	CanonicalAddressSchema,
	defineRoute,
	error,
	json,
	jsonBody,
	networkQuery,
	unauthorized,
	unavailable,
	withAppSession,
	type V1App,
} from './openapi';

// The routes an app on any origin calls. `src/index.ts` opens CORS for them.
export const CONNECT_PATH_PREFIX = '/v1/connect/';

const noAppSession = error('No valid app session.');

const createAppSessionRoute = createRoute({
	method: 'post',
	path: '/accounts/{address}/app-sessions',
	summary: 'Open an app session',
	...authenticated,
	description:
		'Pods Connect: lets the app at an origin use the account as its wallet. For a caller whose accepted key signs for the account on the network. The session names the origin and the account, lasts 30 days and cannot be revoked. It signs nothing: what the app asks to execute becomes a proposal only when a signer proposes it, and the app can read where those proposals stand.',
	request: {
		params: z.object({ address: CanonicalAddressSchema }),
		query: networkQuery,
		body: jsonBody(CreateAppSessionRequestSchema),
	},
	responses: {
		201: json('The app session.', CreatedAppSessionSchema),
		400: error(
			'The address or origin is invalid, or the network is not supported.',
		),
		401: unauthorized,
		403: error(
			'No caller key is an accepted key of an acting signer set of the account on the network.',
		),
		503: unavailable,
	},
});

const getAppSessionRoute = createRoute({
	method: 'get',
	path: '/connect/session',
	summary: 'Read an app session',
	...withAppSession,
	description:
		'What the app session sent as the bearer token says. Open to any origin.',
	responses: {
		200: json(
			'The origin and the account the session names.',
			AppSessionSchema,
		),
		401: noAppSession,
	},
});

const getConnectProposalRoute = createRoute({
	method: 'get',
	path: '/connect/proposals/{digest}',
	summary: 'Follow a proposal an app asked for',
	...withAppSession,
	description:
		'For the app whose session is the bearer token, and only for a proposal created with a session of the same origin on the session’s account. Open to any origin. A pending proposal whose signatures reach a threshold is looked up on chain, and its outcome recorded.',
	request: {
		params: z.object({ digest: TransactionDigestSchema }),
	},
	responses: {
		200: json(
			'Where the proposal stands and, once executed, its signature and effects from the chain.',
			ConnectProposalSchema,
		),
		400: error(
			'The digest is not a valid transaction digest.',
		),
		401: noAppSession,
		404: error(
			'No proposal the app asked for on the account has this digest.',
		),
	},
});

export const connectRoutes = (app: V1App) => {
	defineRoute(app, createAppSessionRoute, async (c) => {
		const created = await createAppSession({
			address: c.req.valid('param').address,
			origin: c.req.valid('json').origin,
			network: c.req.valid('query').network,
			networks: SUPPORTED_NETWORKS,
			callerKeys: c.get('publicKeys'),
		});
		return {
			...created,
			expiresAt: created.expiresAt.toISOString(),
		};
	});

	defineRoute(app, getAppSessionRoute, async (c) => {
		const session = c.get('appSession');
		return {
			...session,
			expiresAt: session.expiresAt.toISOString(),
		};
	});

	defineRoute(app, getConnectProposalRoute, async (c) =>
		getConnectProposal(
			c.req.valid('param').digest,
			c.get('appSession'),
		),
	);
};
