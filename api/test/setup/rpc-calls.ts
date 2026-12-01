// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { rpcRequestDuration } from '../../src/metrics';

// How many times the API has called an RPC method so far (see the
// instrumented client in src/utils/client.ts).
export async function rpcCalls(method: string) {
	const { values } = await rpcRequestDuration.get();
	return (
		values.find(
			(value) =>
				value.metricName ===
					'rpc_request_duration_seconds_count' &&
				value.labels.method === method,
		)?.value ?? 0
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
