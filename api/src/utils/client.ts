// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	ObjectError,
	type SuiClientTypes,
} from '@mysten/sui/client';
import { RpcError, SuiGrpcClient } from '@mysten/sui/grpc';

import { LIMITS } from '../constants/limits';
import {
	SUI_RPC_FALLBACK_URL,
	SUI_RPC_URL,
} from '../db/env';
import { ValidationError } from '../errors';
import {
	rpcRequestDuration,
	rpcRequestErrors,
} from '../metrics';

export type SuiNetwork =
	'mainnet' | 'testnet' | 'devnet' | 'localnet';

type Endpoint = 'primary' | 'fallback';

// Gives a node call a deadline and records its duration and errors.
const callNode = (
	network: SuiNetwork,
	endpoint: Endpoint,
	client: SuiGrpcClient,
	method: string,
	options?: { signal?: AbortSignal },
): unknown => {
	const call = Reflect.get(client, method, client) as (
		options: object,
	) => unknown;
	const deadline = AbortSignal.timeout(
		LIMITS.nodeCallDeadlineMs,
	);
	const start = Date.now();
	const result = call.call(client, {
		...options,
		signal: options?.signal
			? AbortSignal.any([options.signal, deadline])
			: deadline,
	});
	// resolveTransactionPlugin calls no node.
	if (!(result instanceof Promise)) return result;
	return result
		.catch((error: unknown) => {
			rpcRequestErrors.inc({
				network,
				method,
				endpoint,
				error_type: deadline.aborted
					? 'timeout'
					: error instanceof Error
						? error.name
						: 'unknown',
			});
			// The shared chain identifier read rejects with the signal's reason.
			if (deadline.aborted && !(error instanceof RpcError))
				throw new RpcError(
					`${method} timed out`,
					'DEADLINE_EXCEEDED',
				);
			throw error;
		})
		.finally(() =>
			rpcRequestDuration.observe(
				{ network, method, endpoint },
				(Date.now() - start) / 1000,
			),
		);
};

// The node was not reached or did not answer in time; any other error is its answer.
const isUnreachable = (error: unknown) =>
	error instanceof RpcError &&
	(error.code === 'UNAVAILABLE' ||
		error.code === 'DEADLINE_EXCEEDED');

// Sends each node call through callNode, and once more to the fallback when the primary was unreachable.
const withDeadlineAndMetrics = (
	network: SuiNetwork,
	client: SuiGrpcClient,
	fallback?: SuiGrpcClient,
) =>
	new Proxy(client, {
		get(target, property) {
			const value: unknown = Reflect.get(
				target,
				property,
				target,
			);
			if (
				typeof property !== 'string' ||
				property === 'constructor' ||
				!Object.hasOwn(SuiGrpcClient.prototype, property) ||
				typeof value !== 'function'
			)
				return value;
			return (options?: { signal?: AbortSignal }) => {
				const result = callNode(
					network,
					'primary',
					target,
					property,
					options,
				);
				if (!fallback || !(result instanceof Promise))
					return result;
				return result.catch((error: unknown) => {
					if (
						options?.signal?.aborted ||
						!isUnreachable(error)
					)
						throw error;
					return callNode(
						network,
						'fallback',
						fallback,
						property,
						options,
					);
				});
			};
		},
	});

const grpcClient = (network: SuiNetwork, baseUrl: string) =>
	new SuiGrpcClient({
		network,
		baseUrl,
		// The SDK sends its shared chain identifier read without a signal.
		fetch: ((input, init) =>
			fetch(input, {
				...init,
				signal:
					init?.signal ??
					AbortSignal.timeout(LIMITS.nodeCallDeadlineMs),
			})) as typeof fetch,
	});

export const createSuiClient = (
	network: SuiNetwork,
	baseUrl: string,
	fallbackUrl?: string,
) =>
	withDeadlineAndMetrics(
		network,
		grpcClient(network, baseUrl),
		fallbackUrl
			? grpcClient(network, fallbackUrl)
			: undefined,
	);

// One client per network, shared between requests.
const clients = new Map<SuiNetwork, SuiGrpcClient>();

export const getSuiClient = (network: SuiNetwork) => {
	let client = clients.get(network);
	if (!client) {
		client = createSuiClient(
			network,
			SUI_RPC_URL[network],
			SUI_RPC_FALLBACK_URL[network],
		);
		clients.set(network, client);
	}
	return client;
};

// Query a list of objects
// TODO: use a data loader to share queries across requests.
export const queryAllOwnedObjects = async (
	objectIds: string[],
	network: SuiNetwork,
) => {
	const uniqueObjectIds = Array.from(new Set(objectIds));

	if (uniqueObjectIds.length === 0) {
		return [];
	}

	const batches = batchObjectRequests(uniqueObjectIds, 100);

	const allOwnedObjects: SuiClientTypes.Object[] = [];

	// Go through the batches & query the objects, pick out the `AddressOwner` ones.
	await Promise.all(
		batches.map(async (batch) => {
			const objects = await getSuiClient(
				network,
			).getObjects({
				objectIds: batch,
			});

			for (const object of objects.objects) {
				// A missing object is the caller's mistake, not a failed lookup.
				if (
					object instanceof ObjectError &&
					object.reason === 'notFound'
				) {
					throw new ValidationError(
						`Object ${object.objectId} does not exist or has been deleted.`,
					);
				}
				if (object instanceof Error) {
					throw new Error(
						`Failed to get object: ${object.message}`,
					);
				}
				if (
					object.owner &&
					object.owner.$kind === 'AddressOwner'
				) {
					allOwnedObjects.push(object);
				}
			}
		}),
	);

	return allOwnedObjects;
};

function batchObjectRequests<T>(
	objectIds: T[],
	batchSize: number,
) {
	const batches = [];
	for (let i = 0; i < objectIds.length; i += batchSize) {
		batches.push(objectIds.slice(i, i + batchSize));
	}
	return batches;
}
