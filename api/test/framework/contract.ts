// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Recording, normalizing and comparing API responses with a committed JSON
// fixture, for the contract tests.
import { readFileSync, writeFileSync } from 'node:fs';
import { bcs } from '@mysten/sui/bcs';
import {
	parseSerializedSignature,
	toSerializedSignature,
	type SignatureScheme,
} from '@mysten/sui/cryptography';
import {
	fromBase64,
	isValidSuiAddress,
	isValidTransactionDigest,
	normalizeSuiAddress,
	toBase64,
} from '@mysten/sui/utils';
import {
	publicKeyFromRawBytes,
	publicKeyFromSuiBytes,
} from '@mysten/sui/verify';
import { expect } from 'bun:test';
import { type Hono } from 'hono';

export interface RecordedCall {
	route: string;
	status: number;
	body: unknown;
}

type Kind =
	| 'address'
	| 'publicKey'
	| 'signature'
	| 'digest'
	| 'txBytes'
	| 'id'
	| 'opaque'
	| 'eventId'
	| 'proofSignature'
	| 'timestamp';

// Fields whose value is random by nature, by name.
const FIELD_KINDS: Record<string, Kind> = {
	address: 'address',
	multisigAddress: 'address',
	accountAddress: 'address',
	signerSetAddress: 'address',
	proposerAddress: 'address',
	addedBy: 'address',
	draftedBy: 'address',
	createdBy: 'address',
	executedVia: 'address',
	actor: 'address',
	adds: 'address',
	removes: 'address',
	publicKey: 'publicKey',
	signature: 'signature',
	digest: 'digest',
	transactionDigest: 'digest',
	cancelledProposals: 'digest',
	transactionBytes: 'txBytes',
	id: 'id',
	proposalId: 'id',
	nextCursor: 'id',
	eventId: 'eventId',
};

// Audit log events in a response. Their ids and proof signatures are
// numbered apart, so the placeholders of the older fields do not shift.
const EVENT_FIELDS = new Set(['event', 'events']);

const OPAQUE = /^[A-Za-z0-9+/=_-]{32,}$/;

const attempt = (check: () => boolean) => {
	try {
		return check();
	} catch {
		return false;
	}
};

// A full, normalized address: 0x and 64 lowercase hex digits.
const isAddress = (value: string) =>
	isValidSuiAddress(value) &&
	normalizeSuiAddress(value) === value;

// A Sui public key: base64 of the scheme flag and the key bytes.
const isPublicKey = (value: string) =>
	attempt(
		() =>
			publicKeyFromSuiBytes(value).toSuiPublicKey() ===
			value,
	);

// The scheme of a serialized keypair signature, or undefined if the value is not one.
const signatureScheme = (
	value: string,
): SignatureScheme | undefined => {
	try {
		const parsed = parseSerializedSignature(value);
		if (
			parsed.signature &&
			'publicKey' in parsed &&
			toSerializedSignature({
				signature: parsed.signature,
				signatureScheme: parsed.signatureScheme,
				publicKey: publicKeyFromRawBytes(
					parsed.signatureScheme,
					parsed.publicKey,
				),
			}) === value
		)
			return parsed.signatureScheme;
	} catch {
		// Not a signature.
	}
	return undefined;
};

const isTransactionData = (value: string) =>
	attempt(
		() =>
			toBase64(
				bcs.TransactionData.serialize(
					bcs.TransactionData.parse(fromBase64(value)),
				).toBytes(),
			) === value,
	);

const isIsoTimestamp = (value: string) =>
	attempt(() => new Date(value).toISOString() === value);

const isSafeInteger = (value: string | number) =>
	Number.isSafeInteger(Number(value)) &&
	String(Number(value)) === String(value);

const FORMATS: Partial<
	Record<Kind, (value: string) => boolean>
> = {
	address: isAddress,
	publicKey: isPublicKey,
	signature: (value) => !!signatureScheme(value),
	proofSignature: (value) => !!signatureScheme(value),
	digest: isValidTransactionDigest,
	txBytes: isTransactionData,
	id: isSafeInteger,
	eventId: isSafeInteger,
	timestamp: isIsoTimestamp,
};

export interface NormalizerOptions {
	/** Values that are the same on every run (seeded keys, the addresses built from them, constants): kept as they are. */
	literal?: Iterable<string>;
	/** Puts the signature scheme into signature placeholders: `<signature:ed25519:n>`. */
	signatureSchemes?: boolean;
}

/**
 * Replaces random values with `<kind:n>` placeholders, numbered per kind in
 * order of first appearance. The same raw value always gets the same
 * placeholder, so references between responses stay visible. Ids keep their
 * JSON type: a numeric id becomes `<id:n>`, an id sent as a string becomes
 * `<id:n:string>`. Every value is checked to have its kind's format first; a
 * value that does not throws.
 */
export class Normalizer {
	#placeholders = new Map<string, string>();
	#ids = new Map<string, number>();
	#eventIds = new Map<string, number>();
	#counters = new Map<Kind, number>();
	#literal: Set<string>;
	#signatureSchemes: boolean;
	#call = '';

	constructor({
		literal = [],
		signatureSchemes = false,
	}: NormalizerOptions = {}) {
		this.#literal = new Set(literal);
		this.#signatureSchemes = signatureSchemes;
	}

	#next(kind: Kind) {
		const n = this.#counters.get(kind) ?? 0;
		this.#counters.set(kind, n + 1);
		return n;
	}

	#check(
		kind: Kind,
		value: string | number,
		field: string | undefined,
	) {
		const format = FORMATS[kind];
		if (!format || format(String(value))) return;
		const raw = String(value);
		throw new Error(
			`Not a valid ${kind}: field "${field ?? '(route)'}" in ${this.#call}: ${
				raw.length > 40 ? `${raw.slice(0, 40)}…` : raw
			}`,
		);
	}

	#token(kind: Kind, raw: string) {
		const existing = this.#placeholders.get(raw);
		if (existing) return existing;
		const scheme =
			this.#signatureSchemes &&
			(kind === 'signature' || kind === 'proofSignature')
				? `${signatureScheme(raw)!.toLowerCase()}:`
				: '';
		const placeholder = `<${kind}:${scheme}${this.#next(kind)}>`;
		this.#placeholders.set(raw, placeholder);
		return placeholder;
	}

	#id(
		raw: string | number,
		asString: boolean,
		inEvent = false,
	) {
		const [ids, kind] = inEvent
			? [this.#eventIds, 'eventId' as const]
			: [this.#ids, 'id' as const];
		const key = String(raw);
		let n = ids.get(key);
		if (n === undefined) {
			n = this.#next(kind);
			ids.set(key, n);
		}
		return asString
			? `<${kind}:${n}:string>`
			: `<${kind}:${n}>`;
	}

	#classify(value: string): Kind | undefined {
		if (isAddress(value)) return 'address';
		if (isPublicKey(value)) return 'publicKey';
		if (isValidTransactionDigest(value)) return 'digest';
		if (OPAQUE.test(value)) return 'opaque';
		return undefined;
	}

	#keep(kind: Kind, raw: string) {
		return this.#literal.has(raw)
			? raw
			: this.#token(kind, raw);
	}

	string(
		value: string,
		field?: string,
		inEvent = false,
	): string {
		if (
			field &&
			(/At$/.test(field) || (inEvent && field === 'expiry'))
		) {
			this.#check('timestamp', value, field);
			return '<timestamp>';
		}
		const fieldKind = field
			? FIELD_KINDS[field]
			: undefined;
		if (fieldKind === 'id' || fieldKind === 'eventId') {
			this.#check(fieldKind, value, field);
			return this.#id(
				value,
				true,
				inEvent || fieldKind === 'eventId',
			);
		}
		const kind =
			inEvent && fieldKind === 'signature'
				? 'proofSignature'
				: fieldKind;
		if (kind) this.#check(kind, value, field);
		if (this.#placeholders.has(value))
			return this.#placeholders.get(value)!;
		const found = kind ?? this.#classify(value);
		if (found) return this.#keep(found, value);
		// Free text (messages): keep it, but hide any address it mentions.
		return value.replace(/0x[0-9a-f]{64}/g, (a) =>
			this.#keep('address', a),
		);
	}

	value(
		value: unknown,
		field?: string,
		inEvent = false,
	): unknown {
		if (Array.isArray(value))
			return value.map((v) =>
				this.value(v, field, inEvent),
			);
		if (value && typeof value === 'object')
			return Object.fromEntries(
				Object.entries(value).map(([k, v]) => [
					this.string(k),
					this.value(v, k, inEvent || EVENT_FIELDS.has(k)),
				]),
			);
		if (typeof value === 'string')
			return this.string(value, field, inEvent);
		const fieldKind = field
			? FIELD_KINDS[field]
			: undefined;
		if (
			typeof value === 'number' &&
			(fieldKind === 'id' || fieldKind === 'eventId')
		) {
			this.#check(fieldKind, value, field);
			return this.#id(
				value,
				false,
				inEvent || fieldKind === 'eventId',
			);
		}
		return value;
	}

	route(method: string, path: string): string {
		const url = new URL(path, 'http://placeholder');
		const segments = url.pathname
			.split('/')
			.map((s) => decodeURIComponent(s))
			.map((s) =>
				/^\d+$/.test(s)
					? this.#id(s, false)
					: this.string(s),
			);
		const query = [...url.searchParams.entries()]
			.map(([k, v]) => `${k}=${this.string(v, k)}`)
			.join('&');
		return `${method} ${segments.join('/')}${query ? `?${query}` : ''}`;
	}

	/** The call with its route and body normalized; format errors name it. */
	call(
		{ route, status, body }: RecordedCall,
		index: number,
	) {
		this.#call = `call #${index} (${route})`;
		const [method, path] = route.split(' ');
		return {
			route: this.route(method, path),
			status,
			body: this.value(body),
		};
	}
}

/** Wraps the app so every request and its JSON response are recorded. */
export function recordingApp(
	app: Hono,
	calls: RecordedCall[],
): Hono {
	const request = async (
		path: string,
		init?: RequestInit,
	): Promise<Response> => {
		const response = await app.request(path, init);
		const text = await response.clone().text();
		let body: unknown = text;
		try {
			body = JSON.parse(text);
		} catch {
			// Not JSON; keep the raw text.
		}
		calls.push({
			route: `${init?.method ?? 'GET'} ${path}`,
			status: response.status,
			body,
		});
		return response;
	};
	return { request } as unknown as Hono;
}

/**
 * Normalizes the calls and compares them with the fixture at `file`, or
 * rewrites the fixture when the env var `update` is `1`.
 */
export function expectContract(
	calls: RecordedCall[],
	file: string,
	update: string,
	options?: NormalizerOptions,
) {
	const normalizer = new Normalizer(options);
	const actual = calls.map((call, i) =>
		normalizer.call(call, i),
	);

	if (process.env[update] === '1') {
		writeFileSync(
			file,
			`${JSON.stringify(actual, null, '\t')}\n`,
		);
		// eslint-disable-next-line no-console
		console.warn(
			`${update}=1: rewrote ${file} (${actual.length} calls). Review the diff before committing.`,
		);
		return;
	}

	const expected: typeof actual = JSON.parse(
		readFileSync(file, 'utf8'),
	);

	// Compare call by call so the first changed response is the one reported.
	const length = Math.max(actual.length, expected.length);
	for (let i = 0; i < length; i++) {
		const label = `call #${i}: ${expected[i]?.route ?? actual[i]?.route}`;
		expect(actual[i], label).toEqual(expected[i]);
		// toEqual ignores key order; the contract does not.
		expect(
			JSON.stringify(actual[i], null, 2),
			`${label} (field order)`,
		).toBe(JSON.stringify(expected[i], null, 2));
	}
}
