// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { requiredEnv, requiredListEnv } from '../utils/env';

// What only the API needs, so the indexer starts without it.

// We append `forced_v{x}` when we wanna log everyone off for a good reason.
// V1: We logged people off to make sure we migrate pubkeys to always be with flags.
export const JWT_SECRET =
	'forced_v1_' + requiredEnv('JWT_SECRET');
export const CORS_ALLOWED_ORIGINS = requiredListEnv(
	'CORS_ALLOWED_ORIGINS',
	'CORS_ALLOWED_ORIGINS is not set. Please set it to a comma-separated list of allowed origins.',
);
