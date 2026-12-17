// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

const setEnv = (
	values: Record<string, string | undefined>,
) => {
	for (const [name, value] of Object.entries(values))
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
};

// The app reads its env on load; `load` sees `values`, and this worker's other files see the env as it was.
export async function loadWithEnv<T>(
	values: Record<string, string | undefined>,
	load: () => Promise<T>,
) {
	const previous = Object.fromEntries(
		Object.keys(values).map((name) => [
			name,
			process.env[name],
		]),
	);
	setEnv(values);
	try {
		return await load();
	} finally {
		setEnv(previous);
	}
}
