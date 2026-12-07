// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { APP_ENV } from './support/env';

// Builds the app that `E2E_APP_SERVER=prebuilt` serves.
execFileSync('bunx', ['vite', 'build'], {
	cwd: fileURLToPath(new URL('../app', import.meta.url)),
	env: { ...process.env, ...APP_ENV },
	stdio: 'inherit',
});
