// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	rpcRequestDuration,
	rpcRequestErrors,
} from '../../src/metrics';

// How many times the API has called an RPC method on a node so far (see the
// instrumented client in src/utils/client.ts).
export async function rpcCalls(
	method: string,
	endpoint: 'primary' | 'fallback' = 'primary',
) {
	return (
		(await metricValue(
			rpcRequestDuration,
			{ method, endpoint },
			'rpc_request_duration_seconds_count',
		)) ?? 0
	);
}

// How many of the API's calls to an RPC method on a node have timed out so far.
export async function rpcTimeouts(
	method: string,
	endpoint: 'primary' | 'fallback' = 'primary',
) {
	return (
		(await metricValue(rpcRequestErrors, {
			method,
			endpoint,
			error_type: 'timeout',
		})) ?? 0
	);
}

// A metric's sample whose labels include `labels`; `name` picks a histogram's `_count` or `_sum`.
export async function metricValue(
	metric: {
		get(): Promise<{
			values: {
				value: number;
				labels: Record<string, string | number | undefined>;
				metricName?: string;
			}[];
		}>;
	},
	labels: Record<string, string>,
	name?: string,
) {
	const { values } = await metric.get();
	return values.find(
		(value) =>
			(name === undefined || value.metricName === name) &&
			Object.entries(labels).every(
				([key, label]) => value.labels[key] === label,
			),
	)?.value;
}
