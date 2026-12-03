// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { fromBase58 } from '@mysten/sui/utils';

// Gas paid from an address balance: an object ref whose digest ends in 20 bytes of 0xac.
export const isCoinReservation = (ref: {
	digest: string;
}) => {
	const bytes = fromBase58(ref.digest);
	return (
		bytes.length === 32 &&
		bytes.slice(12).every((byte) => byte === 0xac)
	);
};
