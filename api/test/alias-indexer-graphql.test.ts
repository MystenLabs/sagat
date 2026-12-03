// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// The first fill from GraphQL, only with SUI_GRAPHQL_URL_localnet (see README.md).

import { buildAdd, buildRemove } from '@mysten/sagat';
import { expect, test } from 'bun:test';

import { SUI_GRAPHQL_URL } from '../src/db/env';
import { fetchAliasSet } from '../src/utils/aliases';
import {
	ApiTestFramework,
	newUser,
} from './framework/api-test-framework';
import { mirrorOf } from './setup/acting-sets';
import {
	aliasEventsOf,
	createEnabledAccount,
	createStranger,
	startIndexer,
	untilApplied,
	untilCovered,
	untilState,
} from './setup/alias-indexer';
import { send } from './setup/localnet-transactions';
import {
	createTestApp,
	setupSharedTestEnvironment,
} from './setup/shared-test-setup';
import { getLocalClient } from './setup/sui-network';

setupSharedTestEnvironment();

const client = getLocalClient();

// More than one batch of the fill.
const STRANGERS = 45;

test.skipIf(!SUI_GRAPHQL_URL.localnet)(
	'every change made before and during the fill is mirrored, and an account’s are recorded one by one',
	async () => {
		const framework = new ApiTestFramework(
			await createTestApp(),
		);
		const { account, signer } =
			await createEnabledAccount(framework);
		const strangers = [];
		for (let i = 0; i < STRANGERS; i++)
			strangers.push(await createStranger());

		const alias = newUser().address;
		const events: Awaited<
			ReturnType<typeof aliasEventsOf>
		> = [];
		let last = false;
		const changeAccount = async () => {
			while (!last) {
				const added = events.length % 2 === 0;
				const digest = await send(account, signer, (tx) =>
					(added ? buildAdd : buildRemove)(tx, {
						account,
						alias,
					}),
				);
				events.push({
					action: added ? 'alias.added' : 'alias.removed',
					subject: alias,
					digest,
				});
			}
		};
		const accountChanges = changeAccount();
		const changes = [];
		let indexer:
			ReturnType<typeof startIndexer> | undefined;
		try {
			// So every checkpoint around the one where the fill ends has a change.
			for (const [
				i,
				{ address, signer },
			] of strangers.entries()) {
				if (i === 20) indexer = startIndexer();
				changes.push(
					send(address, signer, (tx) =>
						buildAdd(tx, { account: address, alias }),
					),
				);
				await Bun.sleep(100);
			}
			await Promise.all(changes);
			last = true;
			await accountChanges;
			await untilState('following');
			await untilApplied(account, events.at(-1)!.digest);
			await untilCovered();

			for (const address of [
				account,
				...strangers.map(({ address }) => address),
			]) {
				const onChain = await fetchAliasSet(
					client,
					address,
				);
				const { state, aliases } = await mirrorOf(address);
				expect(state.observedVersion).toBe(
					Number(onChain.version),
				);
				expect(aliases).toEqual(onChain.aliases.sort());
			}
			expect(await aliasEventsOf(account)).toEqual(events);
		} finally {
			last = true;
			await indexer?.stop();
		}
	},
	180_000,
);
