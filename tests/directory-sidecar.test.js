import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
	getDirectorySidecarKey,
	isDirectorySidecarKey,
	parseDirectorySidecar,
	parseResourceSidecar,
	serializeDirectorySidecar,
	serializeResourceSidecar,
	readLegacyDirectoryMarker,
	coalesceDirectoryMetadata,
	getLegacyDirectoryMigrationPlan,
	readResourceSidecarState,
	SIDECAR_INLINE_METADATA_KEY,
} from '../src/domain/directories.js';
import { decodeResourcePath, isReservedWebdavNamespace } from '../src/domain/path.js';
import { DEFAULT_SIDECAR_PREFIX, resolveSidecarConfig } from '../src/shared/sidecar.js';
import { dispatchHandler } from '../src/app/dispatch.js';
import { handleDelete, handleGet, handleMkcol, handlePut } from '../src/webdav/http/handlers.js';
import {
	handleCopy,
	handleLock,
	handleMove,
	handlePropfind,
	handleProppatch,
	handleUnlock,
} from '../src/webdav/index.js';

const { matchesLegacyDirectoryMarker } = await import(
	pathToFileURL(path.resolve('scripts/migrate-directory-sidecars.mjs')).href
);

const LOCK_DETAIL_SAMPLE = {
	token: 'lock-token',
	owner: 'owner',
	scope: 'exclusive',
	depth: 'infinity',
	timeout: 'Second-60',
	expiresAt: 2_500_000_000_000,
	root: '/',
};

const DEAD_PROPERTY_KEY = `dead_property:${encodeURIComponent('DAV:')}:${encodeURIComponent('displayname')}`;
const DISPLAYNAME_PROPERTY = {
	namespaceURI: 'DAV:',
	localName: 'displayname',
	prefix: null,
	valueXml: 'Legacy',
};
const UPDATED_DISPLAYNAME_PROPERTY = {
	...DISPLAYNAME_PROPERTY,
	valueXml: 'Updated',
};
const SIDECAR_DISPLAYNAME_PROPERTY = {
	...DISPLAYNAME_PROPERTY,
	valueXml: 'Sidecar',
};
const CUSTOM_DEAD_PROPERTY_KEY = `dead_property:${encodeURIComponent('urn:example')}:${encodeURIComponent('custom')}`;
const CUSTOM_DEAD_PROPERTY = {
	namespaceURI: 'urn:example',
	localName: 'custom',
	prefix: null,
	valueXml: 'LegacyCustom',
};

test('generates directory sidecar key for resource paths', () => {
	assert.equal(getDirectorySidecarKey('docs/collections'), '.__sidecar__/docs/collections.json');
	assert.equal(getDirectorySidecarKey(''), '.__sidecar__/.json');
});

test('generates directory sidecar key for a custom configured prefix', () => {
	assert.equal(
		getDirectorySidecarKey('docs/collections', { sidecarPrefix: '.__meta__' }),
		'.__meta__/docs/collections.json',
	);
	assert.equal(getDirectorySidecarKey('', { sidecarPrefix: '.__meta__' }), '.__meta__/.json');
});

test('detects sidecar object keys under the configured prefix', () => {
	assert.equal(isDirectorySidecarKey('.__sidecar__/docs.json'), true);
	assert.equal(isDirectorySidecarKey('docs/.__sidecar__.json'), false);
	assert.equal(isDirectorySidecarKey('.__meta__/docs.json', { sidecarPrefix: '.__meta__' }), true);
});

test('detects reserved sidecar namespace paths', () => {
	assert.equal(isReservedWebdavNamespace('.__sidecar__/docs.json'), true);
	assert.equal(isReservedWebdavNamespace('docs/.__sidecar__/meta.json'), false);
	assert.equal(isReservedWebdavNamespace('.__meta__/docs.json', { sidecarPrefix: '.__meta__' }), true);
});

const SIDE_CAR_PROPS = { [DEAD_PROPERTY_KEY]: DISPLAYNAME_PROPERTY };

test('parses valid directory sidecar JSON', () => {
	const payload = JSON.stringify({
		kind: 'directory',
		props: SIDE_CAR_PROPS,
		locks: [LOCK_DETAIL_SAMPLE],
	});

	const parsed = parseDirectorySidecar(payload);
	assert.deepStrictEqual(parsed, {
		kind: 'directory',
		props: SIDE_CAR_PROPS,
		locks: [LOCK_DETAIL_SAMPLE],
	});
});

test('parseDirectorySidecar returns undefined for malformed JSON', () => {
	assert.equal(parseDirectorySidecar('{"kind":'), undefined);
	assert.equal(parseDirectorySidecar('["not", "an", "object"]'), undefined);
});

test('serializes and parses directory sidecar JSON', () => {
	const sidecar = {
		kind: 'directory',
		props: SIDE_CAR_PROPS,
		locks: [],
	};
	const payload = serializeDirectorySidecar(sidecar);
	assert.deepStrictEqual(parseDirectorySidecar(payload), sidecar);
});

test('reads legacy directory marker metadata from stored metadata', () => {
	const metadata = {
		resourcetype: '<collection />',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};

	const legacy = readLegacyDirectoryMarker(metadata);
	assert.deepStrictEqual(legacy, {
		props: SIDE_CAR_PROPS,
		locks: [LOCK_DETAIL_SAMPLE],
	});
});

test('readLegacyDirectoryMarker returns undefined for invalid metadata', () => {
	const metadata = {
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
	};

	assert.equal(readLegacyDirectoryMarker(metadata), undefined);
});

test('reads empty legacy marker when only resourcetype is set', () => {
	const metadata = {
		resourcetype: '<collection />',
	};

	assert.deepStrictEqual(readLegacyDirectoryMarker(metadata), {
		props: undefined,
		locks: undefined,
	});
});

test('falls back to legacy marker metadata when no sidecar exists', () => {
	const metadata = {
		resourcetype: '<collection />',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};

	const legacy = readLegacyDirectoryMarker(metadata);
	assert.ok(legacy);

	const resolved = coalesceDirectoryMetadata(undefined, legacy);
	assert.deepStrictEqual(resolved, {
		kind: 'directory',
		props: legacy.props,
		locks: legacy.locks,
	});
});

test('prefers sidecar metadata when sidecar and legacy marker both exist', () => {
	const sidecar = {
		kind: 'directory',
		props: SIDE_CAR_PROPS,
		locks: [],
	};
	const legacy = {
		props: SIDE_CAR_PROPS,
		locks: [LOCK_DETAIL_SAMPLE],
	};

	const resolved = coalesceDirectoryMetadata(sidecar, legacy);
	assert.deepStrictEqual(resolved, sidecar);
});

test('migration plan creates a sidecar when only the legacy marker exists', () => {
	const legacy = {
		props: SIDE_CAR_PROPS,
		locks: [LOCK_DETAIL_SAMPLE],
	};

	assert.deepStrictEqual(getLegacyDirectoryMigrationPlan(undefined, legacy), {
		action: 'write-sidecar',
		sidecar: {
			kind: 'directory',
			props: SIDE_CAR_PROPS,
			locks: [LOCK_DETAIL_SAMPLE],
		},
	});
});

test('migration plan deletes the legacy marker when an equivalent sidecar already exists', () => {
	const legacy = {
		props: SIDE_CAR_PROPS,
		locks: [LOCK_DETAIL_SAMPLE],
	};
	const existingSidecar = {
		kind: 'directory',
		props: SIDE_CAR_PROPS,
		locks: [LOCK_DETAIL_SAMPLE],
	};

	assert.deepStrictEqual(getLegacyDirectoryMigrationPlan(existingSidecar, legacy), {
		action: 'delete-legacy-marker',
	});
});

test('migration plan reports a conflict when the existing sidecar differs from legacy metadata', () => {
	const legacy = {
		props: SIDE_CAR_PROPS,
		locks: [LOCK_DETAIL_SAMPLE],
	};
	const existingSidecar = {
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: UPDATED_DISPLAYNAME_PROPERTY },
		locks: [LOCK_DETAIL_SAMPLE],
	};

	assert.deepStrictEqual(getLegacyDirectoryMigrationPlan(existingSidecar, legacy), {
		action: 'conflict',
	});
});

test('migration script treats missing legacy lock expiresAt as matching an existing sidecar', () => {
	const metadata = {
		resourcetype: '<collection />',
		lock_records: JSON.stringify([
			{
				token: 'lock-token',
				owner: 'owner',
				scope: 'exclusive',
				depth: 'infinity',
				timeout: 'Second-60',
				root: '/',
			},
		]),
	};
	const existingSidecar = {
		kind: 'directory',
		locks: [
			{
				token: 'lock-token',
				owner: 'owner',
				scope: 'exclusive',
				depth: 'infinity',
				timeout: 'Second-60',
				expiresAt: Date.now() + 60_000,
				root: '/',
			},
		],
	};

	assert.equal(matchesLegacyDirectoryMarker(existingSidecar, metadata), true);
});

test('migration script ignores legacy lock order when matching an existing sidecar', () => {
	const metadata = {
		resourcetype: '<collection />',
		lock_records: JSON.stringify([
			{
				token: 'lock-a',
				owner: 'owner-a',
				scope: 'exclusive',
				depth: '0',
				timeout: 'Second-60',
				expiresAt: 2_500_000_000_000,
				root: '/a',
			},
			{
				token: 'lock-b',
				owner: 'owner-b',
				scope: 'shared',
				depth: 'infinity',
				timeout: 'Second-120',
				expiresAt: 2_500_000_000_100,
				root: '/b',
			},
		]),
	};
	const existingSidecar = {
		kind: 'directory',
		locks: [
			{
				token: 'lock-b',
				owner: 'owner-b',
				scope: 'shared',
				depth: 'infinity',
				timeout: 'Second-120',
				expiresAt: 2_500_000_000_100,
				root: '/b',
			},
			{
				token: 'lock-a',
				owner: 'owner-a',
				scope: 'exclusive',
				depth: '0',
				timeout: 'Second-60',
				expiresAt: 2_500_000_000_000,
				root: '/a',
			},
		],
	};

	assert.equal(matchesLegacyDirectoryMarker(existingSidecar, metadata), true);
});

const RESERVED_URL = 'http://example.com/.__sidecar__/sidecar';
const RESERVED_ROOT_URL = 'http://example.com/.__sidecar__';
const CUSTOM_RESERVED_URL = 'http://example.com/.__meta__/sidecar';
const CUSTOM_RESERVED_ROOT_URL = 'http://example.com/.__meta__';
const VALID_DESTINATION_URL = 'http://example.com/not-reserved';
const BAD_REQUEST_BODY = 'Bad Request';

function createObject(key, options = {}) {
	const etag = options.etag ?? 'etag';
	return {
		key,
		size: options.size ?? 1,
		etag,
		httpEtag: options.httpEtag ?? `"${etag}"`,
		uploaded: options.uploaded ?? new Date('2024-01-01T00:00:00.000Z'),
		httpMetadata: options.httpMetadata ?? {},
		customMetadata: options.customMetadata ?? {},
		bodyText: options.bodyText,
	};
}

function createListingBucket(objects) {
	const objectMap = new Map(objects.map((object) => [object.key, object]));

	return {
		async head(key) {
			return objectMap.get(key) ?? null;
		},
		async get(key, options = {}) {
			const object = objectMap.get(key);
			if (!object) {
				return null;
			}
			const bodyText = object.bodyText ?? '';
			const fullBody = new TextEncoder().encode(bodyText);
			let body = fullBody;
			let range;
			let rangeHeader = options.range?.get?.('Range');
			let suffix = Number(rangeHeader?.match(/^bytes=-(\d+)$/)?.[1] ?? NaN);
			if (Number.isFinite(suffix)) {
				let start = Math.max(fullBody.length - suffix, 0);
				body = fullBody.slice(start);
				range = { suffix };
			}
			return {
				body,
				text: async () => bodyText,
				httpMetadata: object.httpMetadata,
				customMetadata: object.customMetadata,
				size: object.size,
				etag: object.etag,
				httpEtag: object.httpEtag,
				uploaded: object.uploaded,
				range,
			};
		},
		async put() {},
		async delete() {},
		async list(options = {}) {
			const prefix = options.prefix ?? '';
			const delimiter = options.delimiter;
			const matches = [...objectMap.values()].filter((object) => object.key.startsWith(prefix));

			if (!delimiter) {
				return { objects: matches, truncated: false };
			}

			const objects = [];
			const delimitedPrefixes = new Set();

			for (const object of matches) {
				const remainder = object.key.slice(prefix.length);
				if (remainder === '') {
					objects.push(object);
					continue;
				}

				const delimiterIndex = remainder.indexOf(delimiter);
				if (delimiterIndex === -1) {
					objects.push(object);
				} else {
					delimitedPrefixes.add(`${prefix}${remainder.slice(0, delimiterIndex + 1)}`);
				}
			}

			return {
				objects,
				delimitedPrefixes: [...delimitedPrefixes],
				truncated: false,
			};
		},
	};
}

function createTrackingBucket(objects = []) {
	const objectMap = new Map(objects.map((object) => [object.key, { ...object }]));
	const operations = { put: [], delete: [] };

	return {
		objects: objectMap,
		operations,
		async head(key) {
			return objectMap.get(key) ?? null;
		},
		async get(key) {
			const object = objectMap.get(key);
			if (!object) {
				return null;
			}
			const bodyText = object.bodyText ?? '';
			return {
				body: new TextEncoder().encode(bodyText),
				text: async () => bodyText,
				httpMetadata: object.httpMetadata ?? {},
				customMetadata: object.customMetadata ?? {},
				size: object.size ?? 0,
				etag: object.etag ?? 'etag',
				httpEtag: object.httpEtag ?? `"${object.etag ?? 'etag'}"`,
				uploaded: object.uploaded ?? new Date('2024-01-01T00:00:00.000Z'),
			};
		},
		async put(key, body, options = {}) {
			let bodyText = '';
			if (typeof body === 'string') {
				bodyText = body;
			} else if (body instanceof Uint8Array) {
				bodyText = new TextDecoder().decode(body);
			} else if (body instanceof ArrayBuffer) {
				bodyText = new TextDecoder().decode(new Uint8Array(body));
			}
			operations.put.push({ key, bodyText, options });
			const object = createObject(key, {
				bodyText,
				httpMetadata: options.httpMetadata,
				customMetadata: options.customMetadata,
				uploaded: options.uploaded,
			});
			objectMap.set(key, object);
			return object;
		},
		async delete(keys) {
			const deleteKeys = Array.isArray(keys) ? keys : [keys];
			for (const key of deleteKeys) {
				operations.delete.push(key);
				objectMap.delete(key);
			}
		},
		async list(options = {}) {
			const prefix = options.prefix ?? '';
			const delimiter = options.delimiter;
			const matches = [...objectMap.values()].filter((object) => object.key.startsWith(prefix));

			if (!delimiter) {
				return { objects: matches, truncated: false };
			}

			const objects = [];
			const delimitedPrefixes = new Set();

			for (const object of matches) {
				const remainder = object.key.slice(prefix.length);
				if (remainder === '') {
					objects.push(object);
					continue;
				}

				const delimiterIndex = remainder.indexOf(delimiter);
				if (delimiterIndex === -1) {
					objects.push(object);
				} else {
					delimitedPrefixes.add(`${prefix}${remainder.slice(0, delimiterIndex + 1)}`);
				}
			}

			return {
				objects,
				delimitedPrefixes: [...delimitedPrefixes],
				truncated: false,
			};
		},
	};
}

function createDummyBucket() {
	return {
		head: async () => null,
		get: async () => null,
		put: async () => {},
		delete: async () => {},
		list: async () => ({ objects: [], truncated: false }),
	};
}

function createFailingBucket() {
	const failure = async () => {
		throw new Error('Bucket should not be used when reserved destination is rejected');
	};

	return {
		head: failure,
		get: failure,
		put: failure,
		delete: failure,
		list: failure,
	};
}

function makeReservedRequest(method, options = {}) {
	return new Request(RESERVED_URL, { method, ...options });
}

const RESERVED_METHODS = [
	{ method: 'GET' },
	{ method: 'OPTIONS' },
	{ method: 'PUT', body: 'data' },
	{ method: 'MKCOL' },
	{
		method: 'PROPPATCH',
		body: '<?xml version="1.0" encoding="utf-8"?>\n<propertyupdate xmlns="DAV:"><set><prop><displayname>name</displayname></prop></set></propertyupdate>',
		headers: { 'Content-Type': 'application/xml' },
	},
	{
		method: 'LOCK',
		body: '<?xml version="1.0" encoding="utf-8"?><lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype><owner><href>owner</href></owner></lockinfo>',
		headers: { 'Content-Type': 'application/xml' },
	},
	{ method: 'COPY', headers: { Destination: VALID_DESTINATION_URL } },
	{ method: 'MOVE', headers: { Destination: VALID_DESTINATION_URL } },
];

async function assertBadRequestResponse(response) {
	assert.equal(response.status, 400);
	const body = await response.text();
	assert.equal(body, BAD_REQUEST_BODY);
}

for (const { method, body, headers } of RESERVED_METHODS) {
	test(`${method} request path rejects reserved namespace`, async () => {
		const request = makeReservedRequest(method, { body, headers });
		const response = await dispatchHandler(request, createDummyBucket());
		await assertBadRequestResponse(response);
	});
}

test('GET request root path rejects reserved namespace', async () => {
	const request = new Request(RESERVED_ROOT_URL, { method: 'GET' });
	const response = await dispatchHandler(request, createDummyBucket());
	await assertBadRequestResponse(response);
});

test('GET request path rejects a custom configured reserved namespace', async () => {
	const request = new Request(CUSTOM_RESERVED_URL, { method: 'GET' });
	const response = await dispatchHandler(request, createDummyBucket(), { sidecarPrefix: '.__meta__' });
	await assertBadRequestResponse(response);
});

test('GET request root path rejects a custom configured reserved namespace', async () => {
	const request = new Request(CUSTOM_RESERVED_ROOT_URL, { method: 'GET' });
	const response = await dispatchHandler(request, createDummyBucket(), { sidecarPrefix: '.__meta__' });
	await assertBadRequestResponse(response);
});

test('COPY rejects reserved destination paths before bucket work', async () => {
	const request = new Request('http://example.com/allowed', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/.__sidecar__/internal',
		},
	});
	const response = await handleCopy(request, createFailingBucket());
	await assertBadRequestResponse(response);
});

test('MOVE rejects reserved destination paths before bucket work', async () => {
	const request = new Request('http://example.com/allowed', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/.__sidecar__/internal',
		},
	});
	const response = await handleMove(request, createFailingBucket());
	await assertBadRequestResponse(response);
});

test('COPY rejects exact-root reserved destination before bucket work', async () => {
	const request = new Request('http://example.com/allowed', {
		method: 'COPY',
		headers: {
			Destination: RESERVED_ROOT_URL,
		},
	});
	const response = await handleCopy(request, createFailingBucket());
	await assertBadRequestResponse(response);
});

test('MOVE rejects exact-root reserved destination before bucket work', async () => {
	const request = new Request('http://example.com/allowed', {
		method: 'MOVE',
		headers: {
			Destination: RESERVED_ROOT_URL,
		},
	});
	const response = await handleMove(request, createFailingBucket());
	await assertBadRequestResponse(response);
});

test('PUT does not treat sidecar-only parent as a collection', async () => {
	const operations = { put: [] };
	const bucket = {
		operations,
		async head(key) {
			if (key === '.__sidecar__/parent.json') {
				return createObject(key);
			}
			return null;
		},
		async get() {
			return null;
		},
		async put(key) {
			operations.put.push(key);
		},
		async delete() {},
		async list() {
			return { objects: [], truncated: false };
		},
	};
	const request = new Request('http://example.com/parent/file.txt', {
		method: 'PUT',
		body: 'data',
	});

	const response = await handlePut(request, bucket);

	assert.equal(response.status, 409);
	assert.deepEqual(operations.put, []);
});

test('PUT accepts a parent collection created by MKCOL sidecar state', async () => {
	const bucket = createTrackingBucket();

	const mkcolResponse = await handleMkcol(new Request('http://example.com/parent/', { method: 'MKCOL' }), bucket);
	const putResponse = await handlePut(
		new Request('http://example.com/parent/file.txt', {
			method: 'PUT',
			body: 'data',
		}),
		bucket,
	);

	assert.equal(mkcolResponse.status, 201);
	assert.equal(putResponse.status, 201);
	assert.equal(bucket.objects.has('parent/file.txt'), true);
});

test('PUT cancels unused inline ancestor bodies without waiting for stream cleanup', async () => {
	const parents = Array.from({ length: 39 }, (_, i) => 'a/'.repeat(i + 1).slice(0, -1));
	const file = `${parents.at(-1)}/file.txt`;
	const bodyText = '{"kind":"directory"}';
	const bucket = createTrackingBucket([
		createObject(file),
		...parents.map((parent) =>
			createObject(`.__sidecar__/${parent}.json`, {
				bodyText,
				customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: bodyText },
			}),
		),
	]);
	const get = bucket.get;
	let cancelled = 0;
	bucket.get = async (key) => {
		const object = await get(key);
		if (!object) return null;
		object.body = new ReadableStream({
			cancel() {
				cancelled++;
				if (cancelled === 1) throw new Error('stream already disconnected');
				return new Promise(() => {});
			},
		});
		return object;
	};

	const response = await dispatchHandler(
		new Request(`http://example.com/${file}`, { method: 'PUT', body: 'x' }),
		bucket,
	);
	assert.equal(response.status, 204);
	assert.equal(cancelled, parents.length);
});

test('PUT returns ETag and Last-Modified headers for stored objects', async () => {
	const bucket = createTrackingBucket();
	const request = new Request('http://example.com/file.txt', {
		method: 'PUT',
		body: 'data',
	});

	const response = await handlePut(request, bucket);

	assert.equal(response.status, 201);
	assert.equal(response.headers.get('ETag'), '"etag"');
	assert.equal(response.headers.get('Last-Modified'), 'Mon, 01 Jan 2024 00:00:00 GMT');
});

test('PUT rejects stale If-Unmodified-Since for an existing object', async () => {
	const bucket = createTrackingBucket([
		createObject('file.txt', {
			bodyText: 'old',
			uploaded: new Date('2024-01-02T00:00:00.000Z'),
		}),
	]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PUT',
		headers: {
			'If-Unmodified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT',
		},
		body: 'new',
	});

	const response = await handlePut(request, bucket);

	assert.equal(response.status, 412);
	assert.equal(bucket.operations.put.length, 0);
});

test('PUT rejects collection paths with query strings', async () => {
	const bucket = createTrackingBucket();
	const response = await handlePut(
		new Request('http://example.com/docs/?download=1', {
			method: 'PUT',
			body: 'data',
		}),
		bucket,
	);

	assert.equal(response.status, 405);
	assert.equal(response.headers.get('Allow')?.includes('PUT'), true);
	assert.equal(response.headers.get('DAV'), '1, 2');
	assert.equal(bucket.operations.put.length, 0);
});

test('GET resolves implicit directories from child prefixes', async () => {
	const bucket = createListingBucket([createObject('docs/readme.txt')]);
	const request = new Request('http://example.com/docs/', { method: 'GET' });

	const response = await handleGet(request, bucket);

	assert.equal(response.status, 200);
	const body = await response.text();
	assert.match(body, /readme\.txt/);
});

test('GET preserves directory listing behavior when the URL has a query string', async () => {
	const bucket = createListingBucket([createObject('docs/readme.txt')]);
	const response = await handleGet(new Request('http://example.com/docs/?v=1', { method: 'GET' }), bucket);

	assert.equal(response.status, 200);
	assert.match(await response.text(), /readme\.txt/);
});

test('GET directory listing uses the resource key instead of Content-Disposition', async () => {
	const bucket = createListingBucket([
		createObject('docs/readme.txt', {
			httpMetadata: { contentDisposition: 'attachment; filename="ignored.txt"' },
		}),
	]);
	const response = await handleGet(new Request('http://example.com/docs/', { method: 'GET' }), bucket);

	assert.equal(response.status, 200);
	const body = await response.text();
	assert.match(body, /readme\.txt/);
	assert.doesNotMatch(body, /ignored\.txt/);
});

test('GET returns ETag and Last-Modified headers for file objects', async () => {
	const bucket = createListingBucket([createObject('docs/readme.txt')]);
	const request = new Request('http://example.com/docs/readme.txt', { method: 'GET' });

	const response = await handleGet(request, bucket);

	assert.equal(response.status, 200);
	assert.equal(response.headers.get('ETag'), '"etag"');
	assert.equal(response.headers.get('Last-Modified'), 'Mon, 01 Jan 2024 00:00:00 GMT');
});

test('GET handles suffix ranges without producing a negative content offset', async () => {
	const bucket = createListingBucket([createObject('docs/readme.txt', { bodyText: 'hello', size: 5 })]);
	const response = await handleGet(
		new Request('http://example.com/docs/readme.txt', {
			method: 'GET',
			headers: { Range: 'bytes=-10' },
		}),
		bucket,
	);

	assert.equal(response.status, 206);
	assert.equal(response.headers.get('Content-Range'), 'bytes 0-4/5');
	assert.equal(await response.text(), 'hello');
});

test('GET root listing includes sidecar-backed empty directories and hides internal keys', async () => {
	const bucket = createListingBucket([createObject('.__sidecar__/empty.json')]);
	const request = new Request('http://example.com/', { method: 'GET' });

	const response = await handleGet(request, bucket);

	assert.equal(response.status, 200);
	const body = await response.text();
	assert.match(body, /href="\/empty\/"/);
	assert.equal(body.includes('.__sidecar__'), false);
});

test('PROPFIND depth=1 includes implicit directories from child prefixes', async () => {
	const bucket = createListingBucket([createObject('docs/readme.txt')]);
	const request = new Request('http://example.com/', {
		method: 'PROPFIND',
		headers: { Depth: '1' },
	});

	const response = await handlePropfind(request, bucket);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<href>\/docs\/<\/href>/);
});

test('PROPFIND depth=1 includes sidecar-backed empty directories and hides internal keys', async () => {
	const bucket = createListingBucket([createObject('.__sidecar__/empty.json')]);
	const request = new Request('http://example.com/', {
		method: 'PROPFIND',
		headers: { Depth: '1' },
	});

	const response = await handlePropfind(request, bucket);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<href>\/empty\/<\/href>/);
	assert.equal(body.includes('.__sidecar__'), false);
});

test('PROPFIND uses sidecar metadata for dead properties', async () => {
	const payload = JSON.stringify({
		kind: 'directory',
		props: SIDE_CAR_PROPS,
	});
	const bucket = createListingBucket([createObject('.__sidecar__/empty.json', { bodyText: payload })]);
	const request = new Request('http://example.com/empty/', {
		method: 'PROPFIND',
		headers: { Depth: '0' },
	});

	const response = await handlePropfind(request, bucket);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<displayname[^>]*>Legacy<\/displayname>/);
});

test('PROPFIND returns quoted getetag values that match file response headers', async () => {
	const bucket = createListingBucket([createObject('file.txt')]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PROPFIND',
		headers: { Depth: '0' },
	});

	const response = await handlePropfind(request, bucket);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<getetag>&quot;etag&quot;<\/getetag>/);
});

test('PROPFIND returns ISO 8601 creationdate for file resources', async () => {
	const bucket = createListingBucket([
		createObject('file.txt', {
			uploaded: new Date('2024-01-01T00:00:00.000Z'),
		}),
	]);
	const response = await handlePropfind(
		new Request('http://example.com/file.txt', {
			method: 'PROPFIND',
			headers: { Depth: '0' },
		}),
		bucket,
	);

	assert.equal(response.status, 207);
	assert.match(await response.text(), /<creationdate>2024-01-01T00:00:00\.000Z<\/creationdate>/);
});

test('PROPFIND does not invent timestamps for implicit directories', async () => {
	const bucket = createListingBucket([createObject('docs/readme.txt')]);
	const response = await handlePropfind(
		new Request('http://example.com/docs/', {
			method: 'PROPFIND',
			headers: { Depth: '0' },
		}),
		bucket,
	);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.doesNotMatch(body, /<creationdate>/);
	assert.doesNotMatch(body, /<getlastmodified>/);
});

test('PROPFIND uses stable sidecar timestamps for sidecar-only directories', async () => {
	const bucket = createListingBucket([
		createObject('.__sidecar__/empty.json', {
			uploaded: new Date('2024-01-03T00:00:00.000Z'),
		}),
	]);
	const response = await handlePropfind(
		new Request('http://example.com/empty/', {
			method: 'PROPFIND',
			headers: { Depth: '0' },
		}),
		bucket,
	);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<creationdate>2024-01-03T00:00:00\.000Z<\/creationdate>/);
	assert.match(body, /<getlastmodified>Wed, 03 Jan 2024 00:00:00 GMT<\/getlastmodified>/);
});

test('PROPFIND returns displayname based on the resource key instead of Content-Disposition', async () => {
	const bucket = createListingBucket([
		createObject('docs/readme.txt', {
			httpMetadata: { contentDisposition: 'attachment; filename="ignored.txt"' },
		}),
	]);
	const response = await handlePropfind(
		new Request('http://example.com/docs/readme.txt', {
			method: 'PROPFIND',
			headers: { Depth: '0' },
		}),
		bucket,
	);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<displayname>readme\.txt<\/displayname>/);
	assert.doesNotMatch(body, /ignored\.txt/);
});

test('PROPFIND prefers sidecar props over legacy metadata', async () => {
	const sidecarPayload = JSON.stringify({
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: SIDECAR_DISPLAYNAME_PROPERTY },
	});
	const legacyMetadata = {
		resourcetype: '<collection />',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
	};
	const bucket = createListingBucket([
		createObject('docs', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'PROPFIND',
		headers: { Depth: '0' },
	});

	const response = await handlePropfind(request, bucket);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<displayname[^>]*>Sidecar<\/displayname>/);
	assert.equal(body.includes('Legacy'), false);
});

test('PROPFIND ignores legacy metadata when sidecar payload is malformed', async () => {
	const legacyMetadata = {
		resourcetype: '<collection />',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
	};
	const bucket = createListingBucket([
		createObject('docs', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/docs.json', { bodyText: '{' }),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'PROPFIND',
		headers: { Depth: '0' },
	});

	const response = await handlePropfind(request, bucket);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.equal(body.includes('Legacy'), false);
});

test('PROPFIND falls back to legacy directory metadata when no sidecar exists', async () => {
	const legacyMetadata = {
		resourcetype: '<collection />',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
	};
	const bucket = createListingBucket([createObject('legacy', { customMetadata: legacyMetadata })]);
	const request = new Request('http://example.com/legacy/', {
		method: 'PROPFIND',
		headers: { Depth: '0' },
	});

	const response = await handlePropfind(request, bucket);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<displayname[^>]*>Legacy<\/displayname>/);
});

test('PROPFIND ignores malformed dead property metadata on file resources', async () => {
	const bucket = createListingBucket([
		createObject('file.txt', {
			bodyText: 'hello',
			customMetadata: {
				[DEAD_PROPERTY_KEY]: '{',
			},
		}),
	]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PROPFIND',
		headers: { Depth: '0' },
	});

	const response = await handlePropfind(request, bucket);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<displayname>file\.txt<\/displayname>/);
	assert.equal(body.includes('Legacy'), false);
});

test('PROPPATCH writes directory props to sidecar and scrubs legacy metadata', async () => {
	const legacyMetadata = {
		resourcetype: '<collection />',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};
	const bucket = createTrackingBucket([createObject('docs', { customMetadata: legacyMetadata })]);
	const request = new Request('http://example.com/docs/', {
		method: 'PROPPATCH',
		headers: {
			'Content-Type': 'application/xml',
			'Lock-Token': `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`,
		},
		body: '<?xml version="1.0" encoding="utf-8"?>\n<propertyupdate xmlns="DAV:"><set><prop><displayname>Updated</displayname></prop></set></propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const sidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(sidecar);
	assert.deepStrictEqual(parseDirectorySidecar(sidecar.bodyText), {
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: UPDATED_DISPLAYNAME_PROPERTY },
		locks: [LOCK_DETAIL_SAMPLE],
	});
	const updatedObject = bucket.objects.get('docs');
	assert.ok(updatedObject);
	assert.equal(updatedObject.customMetadata[DEAD_PROPERTY_KEY], undefined);
	assert.equal(updatedObject.customMetadata.lock_records, undefined);
	assert.equal(updatedObject.customMetadata.resourcetype, '<collection />');
});

test('PROPPATCH accepts sidecar-only directory without trailing slash', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory' });
	const bucket = createTrackingBucket([createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload })]);
	const request = new Request('http://example.com/docs', {
		method: 'PROPPATCH',
		headers: { 'Content-Type': 'application/xml' },
		body: '<?xml version="1.0" encoding="utf-8"?>\n<propertyupdate xmlns="DAV:"><set><prop><displayname>Updated</displayname></prop></set></propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const sidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(sidecar);
	assert.deepStrictEqual(parseDirectorySidecar(sidecar.bodyText), {
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: UPDATED_DISPLAYNAME_PROPERTY },
	});
});

test('PROPPATCH lazily creates sidecar for implicit directory', async () => {
	const bucket = createTrackingBucket([createObject('docs/readme.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/docs/', {
		method: 'PROPPATCH',
		headers: { 'Content-Type': 'application/xml' },
		body: '<?xml version="1.0" encoding="utf-8"?>\n<propertyupdate xmlns="DAV:"><set><prop><displayname>Updated</displayname></prop></set></propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const sidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(sidecar);
	assert.deepStrictEqual(parseDirectorySidecar(sidecar.bodyText), {
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: UPDATED_DISPLAYNAME_PROPERTY },
	});
	assert.equal(bucket.objects.has('docs'), false);
});

test('PROPPATCH ignores stale sidecar for file paths', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', props: SIDE_CAR_PROPS });
	const bucket = createTrackingBucket([
		createObject('file.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/file.txt.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PROPPATCH',
		headers: { 'Content-Type': 'application/xml' },
		body: '<?xml version="1.0" encoding="utf-8"?>\n<propertyupdate xmlns="DAV:"><set><prop><displayname>Updated</displayname></prop></set></propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const updatedObject = bucket.objects.get('file.txt');
	assert.ok(updatedObject);
	assert.equal(updatedObject.customMetadata[DEAD_PROPERTY_KEY], undefined);
	assert.equal(response.headers.get('ETag'), '"etag"');
	assert.equal(response.headers.get('Last-Modified'), 'Mon, 01 Jan 2024 00:00:00 GMT');
	const sidecar = bucket.objects.get('.__sidecar__/file.txt.json');
	assert.ok(sidecar);
	const parsed = parseResourceSidecar(sidecar.bodyText);
	assert.ok(parsed);
	assert.equal(parsed.kind, 'file');
	assert.deepStrictEqual(parsed.props, { [DEAD_PROPERTY_KEY]: UPDATED_DISPLAYNAME_PROPERTY });
	assert.equal(
		bucket.operations.put.some((entry) => entry.key === '.__sidecar__/file.txt.json'),
		true,
	);
});

test('PROPPATCH does not fall back to legacy when sidecar payload is malformed', async () => {
	const legacyMetadata = {
		resourcetype: '<collection />',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
		[CUSTOM_DEAD_PROPERTY_KEY]: JSON.stringify(CUSTOM_DEAD_PROPERTY),
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};
	const bucket = createTrackingBucket([
		createObject('docs', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/docs.json', { bodyText: '{' }),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'PROPPATCH',
		headers: { 'Content-Type': 'application/xml' },
		body: '<?xml version="1.0" encoding="utf-8"?>\n<propertyupdate xmlns="DAV:"><set><prop><displayname>Updated</displayname></prop></set></propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const sidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(sidecar);
	assert.deepStrictEqual(parseDirectorySidecar(sidecar.bodyText), {
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: UPDATED_DISPLAYNAME_PROPERTY },
	});
});

test('PROPPATCH rejects stale If-Unmodified-Since for file resources', async () => {
	const bucket = createTrackingBucket([
		createObject('file.txt', {
			bodyText: 'hello',
			uploaded: new Date('2024-01-02T00:00:00.000Z'),
		}),
	]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PROPPATCH',
		headers: {
			'Content-Type': 'application/xml',
			'If-Unmodified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT',
		},
		body: '<?xml version="1.0" encoding="utf-8"?>\n<propertyupdate xmlns="DAV:"><set><prop><displayname>Updated</displayname></prop></set></propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 412);
	assert.equal(bucket.operations.put.length, 0);
});

test('LOCK creates sidecar for nested implicit directory', async () => {
	const bucket = createTrackingBucket([createObject('a/b/file.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/a/b/', {
		method: 'LOCK',
		body: '<?xml version="1.0" encoding="utf-8"?><lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>',
		headers: {
			'Content-Type': 'application/xml',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 201);
	const sidecar = bucket.objects.get('.__sidecar__/a/b.json');
	assert.ok(sidecar);
	const parsed = parseDirectorySidecar(sidecar.bodyText);
	assert.ok(parsed?.locks?.length);
});

test('legacy directory markers remain readable', async () => {
	const bucket = createListingBucket([createObject('legacy', { customMetadata: { resourcetype: '<collection />' } })]);
	const request = new Request('http://example.com/legacy/', { method: 'GET' });

	const response = await handleGet(request, bucket);

	assert.equal(response.status, 200);
});

test('MKCOL creates directory sidecar without legacy marker object', async () => {
	const bucket = createTrackingBucket();
	const request = new Request('http://example.com/docs/', { method: 'MKCOL' });

	const response = await handleMkcol(request, bucket);

	assert.equal(response.status, 201);
	assert.deepEqual(
		bucket.operations.put.map((entry) => entry.key),
		['.__sidecar__/docs.json'],
	);
	assert.equal(bucket.objects.has('docs'), false);
	const sidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(sidecar);
	assert.equal(parseDirectorySidecar(sidecar.bodyText).kind, 'directory');
});

test('MKCOL rejects implicit ancestor created by nested sidecar', async () => {
	const bucket = createTrackingBucket([createObject('.__sidecar__/docs/sub.json')]);
	const request = new Request('http://example.com/docs/', { method: 'MKCOL' });

	const response = await handleMkcol(request, bucket);

	assert.equal(response.status, 405);
	assert.equal(response.headers.get('Allow')?.includes('MKCOL'), true);
	assert.equal(response.headers.get('DAV'), '1, 2');
});

test('DELETE removes implicit directory descendants', async () => {
	const bucket = createTrackingBucket([createObject('docs/readme.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/docs/', { method: 'DELETE' });

	const response = await handleDelete(request, bucket);

	assert.equal(response.status, 204);
	assert.ok(bucket.operations.delete.includes('docs/readme.txt'));
});

test('DELETE rejects deleting the repository root', async () => {
	const bucket = createTrackingBucket([createObject('docs/readme.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/', { method: 'DELETE' });

	const response = await handleDelete(request, bucket);

	assert.equal(response.status, 403);
	assert.deepStrictEqual(bucket.operations.delete, []);
});

test('DELETE rejects deleting the repository root before evaluating descendant locks', async () => {
	const bucket = createTrackingBucket([
		createObject('docs/file.txt', {
			bodyText: 'hello',
			customMetadata: { lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]) },
		}),
	]);
	const response = await handleDelete(new Request('http://example.com/', { method: 'DELETE' }), bucket);

	assert.equal(response.status, 403);
	assert.deepStrictEqual(bucket.operations.delete, []);
});

test('DELETE removes directory sidecars and descendants', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory' });
	const bucket = createTrackingBucket([
		createObject('docs/readme.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
		createObject('.__sidecar__/docs/sub.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/docs/', { method: 'DELETE' });

	const response = await handleDelete(request, bucket);

	assert.equal(response.status, 204);
	assert.ok(bucket.operations.delete.includes('docs/readme.txt'));
	assert.ok(bucket.operations.delete.includes('.__sidecar__/docs.json'));
	assert.ok(bucket.operations.delete.includes('.__sidecar__/docs/sub.json'));
});

test('DELETE blocks when directory sidecar lock is missing token', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const bucket = createTrackingBucket([createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload })]);
	const request = new Request('http://example.com/docs/', { method: 'DELETE' });

	const response = await handleDelete(request, bucket);

	assert.equal(response.status, 423);
});

test('DELETE ignores legacy lock when descendant sidecar payload is malformed', async () => {
	const legacyMetadata = {
		resourcetype: '<collection />',
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};
	const bucket = createTrackingBucket([
		createObject('docs/sub', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/docs/sub.json', { bodyText: '{' }),
	]);
	const request = new Request('http://example.com/docs/', { method: 'DELETE' });

	const response = await handleDelete(request, bucket);

	assert.equal(response.status, 204);
});

test('DELETE blocks when descendant sidecar lock is missing token', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const bucket = createTrackingBucket([
		createObject('docs/readme.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/docs/sub.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/docs/', { method: 'DELETE' });

	const response = await handleDelete(request, bucket);

	assert.equal(response.status, 423);
});

test('DELETE rejects stale If-Unmodified-Since for file resources', async () => {
	const bucket = createTrackingBucket([
		createObject('file.txt', {
			bodyText: 'hello',
			uploaded: new Date('2024-01-02T00:00:00.000Z'),
		}),
	]);
	const request = new Request('http://example.com/file.txt', {
		method: 'DELETE',
		headers: {
			'If-Unmodified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT',
		},
	});

	const response = await handleDelete(request, bucket);

	assert.equal(response.status, 412);
	assert.equal(bucket.operations.delete.length, 0);
});

test('COPY rejects overwrite when destination exists implicitly', async () => {
	const bucket = createTrackingBucket([
		createObject('dest/readme.txt', { bodyText: 'existing' }),
		createObject('source/readme.txt', { bodyText: 'new' }),
	]);
	const request = new Request('http://example.com/source/', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/dest/',
			Overwrite: 'F',
		},
	});

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 412);
});

test('COPY blocks when destination sidecar lock is missing token', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const bucket = createTrackingBucket([
		createObject('source/readme.txt', { bodyText: 'new' }),
		createObject('.__sidecar__/dest.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/source/', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/dest/',
		},
	});

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 423);
});

test('COPY blocks when destination has both sidecar and legacy object lock', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const legacyMetadata = {
		resourcetype: '<collection />',
		lock_records: JSON.stringify([{ ...LOCK_DETAIL_SAMPLE, token: 'legacy-token' }]),
	};
	const bucket = createTrackingBucket([
		createObject('source/readme.txt', { bodyText: 'new' }),
		createObject('dest', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/dest.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/source/', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/dest/',
		},
	});

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 423);
});

test('MOVE deletes implicit destination before transfer and responds 204', async () => {
	const bucket = createTrackingBucket([
		createObject('dest/readme.txt', { bodyText: 'existing' }),
		createObject('source/readme.txt', { bodyText: 'new' }),
	]);
	const request = new Request('http://example.com/source/', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/dest/',
		},
	});

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 204);
	assert.ok(bucket.objects.has('dest/readme.txt'));
	assert.equal(bucket.objects.get('dest/readme.txt').bodyText, 'new');
	assert.ok(bucket.operations.delete.includes('dest/readme.txt'));
});

test('MOVE blocks when source sidecar lock is missing token', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const bucket = createTrackingBucket([
		createObject('source/readme.txt', { bodyText: 'new' }),
		createObject('.__sidecar__/source.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/source/', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/dest/',
		},
	});

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 423);
});

test('UNLOCK removes sidecar-only directory lock', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const bucket = createTrackingBucket([createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload })]);
	const request = new Request('http://example.com/docs/', {
		method: 'UNLOCK',
		headers: {
			'Lock-Token': `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`,
		},
	});

	const response = await handleUnlock(request, bucket);

	assert.equal(response.status, 204);
	const updated = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updated);
	assert.deepStrictEqual(parseDirectorySidecar(updated.bodyText), { kind: 'directory' });
});

test('UNLOCK removes mixed-state directory locks from object and sidecar', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const legacyMetadata = {
		resourcetype: '<collection />',
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};
	const bucket = createTrackingBucket([
		createObject('docs', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'UNLOCK',
		headers: {
			'Lock-Token': `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`,
		},
	});

	const response = await handleUnlock(request, bucket);

	assert.equal(response.status, 204);
	const updatedSidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updatedSidecar);
	assert.deepStrictEqual(parseDirectorySidecar(updatedSidecar.bodyText), { kind: 'directory' });
	const updatedObject = bucket.objects.get('docs');
	assert.ok(updatedObject);
	assert.equal(updatedObject.customMetadata.lock_records, undefined);
});

test('LOCK refresh works for sidecar-only directory lock', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const bucket = createTrackingBucket([createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload })]);
	const request = new Request('http://example.com/docs/', {
		method: 'LOCK',
		headers: {
			'Lock-Token': `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`,
			Timeout: 'Second-120',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 200);
	const updated = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updated);
	const parsed = parseDirectorySidecar(updated.bodyText);
	assert.ok(parsed?.locks?.some((lock) => lock.token === LOCK_DETAIL_SAMPLE.token));
});

test('LOCK refresh migrates legacy directory lock to sidecar', async () => {
	const legacyMetadata = {
		resourcetype: '<collection />',
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};
	const bucket = createTrackingBucket([createObject('docs', { customMetadata: legacyMetadata })]);
	const request = new Request('http://example.com/docs/', {
		method: 'LOCK',
		headers: {
			'Lock-Token': `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`,
			Timeout: 'Second-120',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 200);
	const updatedSidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updatedSidecar);
	const parsed = parseDirectorySidecar(updatedSidecar.bodyText);
	const refreshedSidecar = parsed?.locks?.find((lock) => lock.token === LOCK_DETAIL_SAMPLE.token);
	assert.ok(refreshedSidecar);
	assert.equal(refreshedSidecar.timeout, 'Second-120');
	const updatedObject = bucket.objects.get('docs');
	assert.ok(updatedObject);
	assert.equal(updatedObject.customMetadata.lock_records, undefined);
});

test('LOCK refresh updates mixed-state sidecar locks', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const legacyMetadata = {
		resourcetype: '<collection />',
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};
	const bucket = createTrackingBucket([
		createObject('docs', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'LOCK',
		headers: {
			'Lock-Token': `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`,
			Timeout: 'Second-120',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 200);
	const updated = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updated);
	const parsed = parseDirectorySidecar(updated.bodyText);
	const refreshedSidecar = parsed?.locks?.find((lock) => lock.token === LOCK_DETAIL_SAMPLE.token);
	assert.ok(refreshedSidecar);
	assert.equal(refreshedSidecar.timeout, 'Second-120');
	const updatedObject = bucket.objects.get('docs');
	assert.ok(updatedObject);
	assert.equal(updatedObject.customMetadata.lock_records, undefined);
});

test('LOCK refresh through a child resource returns the ancestor collection lock', async () => {
	const collectionLock = {
		...LOCK_DETAIL_SAMPLE,
		root: '/docs/',
	};
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [collectionLock] });
	const bucket = createTrackingBucket([
		createObject('docs/file.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/docs/file.txt', {
		method: 'LOCK',
		headers: {
			If: `(<urn:uuid:${collectionLock.token}>)`,
			Timeout: 'Second-120',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 200);
	const body = await response.text();
	assert.match(body, new RegExp(collectionLock.token));
	assert.match(body, /\/docs\//);
	const updated = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updated);
	const parsed = parseDirectorySidecar(updated.bodyText);
	const refreshedLock = parsed?.locks?.find((lock) => lock.token === collectionLock.token);
	assert.ok(refreshedLock);
	assert.equal(refreshedLock.timeout, 'Second-120');
});

test('DELETE rejects unsupported complex If headers for lock evaluation', async () => {
	const bucket = createTrackingBucket([
		createObject('file.txt', {
			bodyText: 'hello',
			customMetadata: { lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]) },
		}),
	]);
	const request = new Request('http://example.com/file.txt', {
		method: 'DELETE',
		headers: {
			If: `(Not <urn:uuid:${LOCK_DETAIL_SAMPLE.token}>)`,
		},
	});

	const response = await handleDelete(request, bucket);

	assert.equal(response.status, 412);
	assert.deepStrictEqual(bucket.operations.delete, []);
});

test('DELETE accepts tagged If headers that carry the active lock token', async () => {
	const bucket = createTrackingBucket([
		createObject('file.txt', {
			bodyText: 'hello',
			customMetadata: { lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]) },
		}),
	]);
	const response = await handleDelete(
		new Request('http://example.com/file.txt', {
			method: 'DELETE',
			headers: {
				If: `</file.txt> (<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>)`,
			},
		}),
		bucket,
	);

	assert.equal(response.status, 204);
	assert.deepStrictEqual(bucket.operations.delete, ['file.txt', '.__sidecar__/file.txt.json']);
});

test('DELETE accepts tagged If headers for an ancestor collection lock', async () => {
	const sidecarPayload = serializeDirectorySidecar({
		kind: 'directory',
		locks: [LOCK_DETAIL_SAMPLE],
	});
	const bucket = createTrackingBucket([
		createObject('docs/file.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
	]);
	const response = await handleDelete(
		new Request('http://example.com/docs/file.txt', {
			method: 'DELETE',
			headers: {
				If: `</docs/> (<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>)`,
			},
		}),
		bucket,
	);

	assert.equal(response.status, 204);
	assert.deepStrictEqual(bucket.operations.delete, ['docs/file.txt', '.__sidecar__/docs/file.txt.json']);
});

test('DELETE rejects tagged If headers for a different resource path', async () => {
	const sidecarPayload = serializeDirectorySidecar({
		kind: 'directory',
		locks: [LOCK_DETAIL_SAMPLE],
	});
	const bucket = createTrackingBucket([
		createObject('docs/file.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
	]);
	const response = await handleDelete(
		new Request('http://example.com/docs/file.txt', {
			method: 'DELETE',
			headers: {
				If: `</other/> (<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>)`,
			},
		}),
		bucket,
	);

	assert.equal(response.status, 423);
	assert.deepStrictEqual(bucket.operations.delete, []);
});

test('DELETE accepts If headers that combine a lock token and a matching ETag', async () => {
	const bucket = createTrackingBucket([
		createObject('file.txt', {
			bodyText: 'hello',
			etag: 'etag-1',
			customMetadata: { lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]) },
		}),
	]);
	const response = await handleDelete(
		new Request('http://example.com/file.txt', {
			method: 'DELETE',
			headers: {
				If: `(<urn:uuid:${LOCK_DETAIL_SAMPLE.token}> ["etag-1"])`,
			},
		}),
		bucket,
	);

	assert.equal(response.status, 204);
	assert.deepStrictEqual(bucket.operations.delete, ['file.txt', '.__sidecar__/file.txt.json']);
});

test('LOCK creates sidecar lock on explicit sidecar-only directory', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory' });
	const bucket = createTrackingBucket([createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload })]);
	const request = new Request('http://example.com/docs/', {
		method: 'LOCK',
		body: '<?xml version="1.0" encoding="utf-8"?><lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>',
		headers: {
			'Content-Type': 'application/xml',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 201);
	const updated = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updated);
	const parsed = parseDirectorySidecar(updated.bodyText);
	assert.ok(parsed?.locks?.length);
});

test('LOCK accepts sidecar-only directory without trailing slash', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory' });
	const bucket = createTrackingBucket([createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload })]);
	const request = new Request('http://example.com/docs', {
		method: 'LOCK',
		body: '<?xml version="1.0" encoding="utf-8"?><lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>',
		headers: {
			'Content-Type': 'application/xml',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 201);
	const updated = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updated);
	const parsed = parseDirectorySidecar(updated.bodyText);
	assert.ok(parsed?.locks?.length);
});

test('LOCK creates sidecar lock on implicit directory', async () => {
	const bucket = createTrackingBucket([createObject('docs/readme.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/docs/', {
		method: 'LOCK',
		body: '<?xml version="1.0" encoding="utf-8"?><lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>',
		headers: {
			'Content-Type': 'application/xml',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 201);
	const updated = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updated);
	const parsed = parseDirectorySidecar(updated.bodyText);
	assert.ok(parsed?.locks?.length);
	assert.equal(bucket.objects.has('docs'), false);
});

test('LOCK creates a null resource under a sidecar-backed parent collection', async () => {
	const bucket = createTrackingBucket([
		createObject('.__sidecar__/docs.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
	]);
	const request = new Request('http://example.com/docs/unmapped.txt', {
		method: 'LOCK',
		body: '<?xml version="1.0" encoding="utf-8"?><lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>',
		headers: {
			'Content-Type': 'application/xml',
			Depth: '0',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 201);
	assert.equal(bucket.objects.has('docs/unmapped.txt'), true);
});

test('LOCK refresh ignores legacy lock when sidecar has different token', async () => {
	const sidecarPayload = serializeDirectorySidecar({
		kind: 'directory',
		locks: [{ ...LOCK_DETAIL_SAMPLE, token: 'sidecar-token' }],
	});
	const legacyMetadata = {
		resourcetype: '<collection />',
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};
	const bucket = createTrackingBucket([
		createObject('docs', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'LOCK',
		headers: {
			'Lock-Token': `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`,
			Timeout: 'Second-120',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 423);
	const updatedSidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updatedSidecar);
	const parsed = parseDirectorySidecar(updatedSidecar.bodyText);
	assert.ok(parsed?.locks?.some((lock) => lock.token === 'sidecar-token'));
	assert.equal(
		parsed?.locks?.some((lock) => lock.token === LOCK_DETAIL_SAMPLE.token),
		false,
	);
	const updatedObject = bucket.objects.get('docs');
	assert.ok(updatedObject);
	const objectLocks = JSON.parse(updatedObject.customMetadata.lock_records ?? '[]');
	assert.ok(objectLocks.some((lock) => lock.token === LOCK_DETAIL_SAMPLE.token));
});

test('LOCK ignores stale sidecar for file paths', async () => {
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const bucket = createTrackingBucket([
		createObject('file.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/file.txt.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/file.txt', {
		method: 'LOCK',
		body: '<?xml version="1.0" encoding="utf-8"?><lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>',
		headers: {
			'Content-Type': 'application/xml',
		},
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 201);
	const updatedObject = bucket.objects.get('file.txt');
	assert.ok(updatedObject);
	assert.equal(updatedObject.customMetadata.lock_records, undefined);
	const sidecar = bucket.objects.get('.__sidecar__/file.txt.json');
	assert.ok(sidecar);
	const parsed = parseResourceSidecar(sidecar.bodyText);
	assert.ok(parsed);
	assert.equal(parsed.kind, 'file');
	assert.ok(parsed.locks?.length);
	assert.equal(
		parsed.locks.some((lock) => lock.token === LOCK_DETAIL_SAMPLE.token),
		false,
	);
	assert.equal(
		bucket.operations.put.some((entry) => entry.key === '.__sidecar__/file.txt.json'),
		true,
	);
});

test('UNLOCK ignores legacy lock when sidecar has different token', async () => {
	const sidecarPayload = serializeDirectorySidecar({
		kind: 'directory',
		locks: [{ ...LOCK_DETAIL_SAMPLE, token: 'sidecar-token' }],
	});
	const legacyMetadata = {
		resourcetype: '<collection />',
		lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
	};
	const bucket = createTrackingBucket([
		createObject('docs', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'UNLOCK',
		headers: {
			'Lock-Token': `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`,
		},
	});

	const response = await handleUnlock(request, bucket);

	assert.equal(response.status, 423);
	const updatedSidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updatedSidecar);
	const parsed = parseDirectorySidecar(updatedSidecar.bodyText);
	assert.ok(parsed?.locks?.some((lock) => lock.token === 'sidecar-token'));
	const updatedObject = bucket.objects.get('docs');
	assert.ok(updatedObject);
	const objectLocks = JSON.parse(updatedObject.customMetadata.lock_records ?? '[]');
	assert.ok(objectLocks.some((lock) => lock.token === LOCK_DETAIL_SAMPLE.token));
});

test('UNLOCK ignores stale sidecar for file paths', async () => {
	const fileLock = { ...LOCK_DETAIL_SAMPLE, token: 'file-token' };
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] });
	const bucket = createTrackingBucket([
		createObject('file.txt', { bodyText: 'hello', customMetadata: { lock_records: JSON.stringify([fileLock]) } }),
		createObject('.__sidecar__/file.txt.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/file.txt', {
		method: 'UNLOCK',
		headers: {
			'Lock-Token': `<urn:uuid:${fileLock.token}>`,
		},
	});

	const response = await handleUnlock(request, bucket);

	assert.equal(response.status, 204);
	const updatedObject = bucket.objects.get('file.txt');
	assert.ok(updatedObject);
	const sidecar = bucket.objects.get('.__sidecar__/file.txt.json');
	assert.ok(sidecar);
	const parsed = parseResourceSidecar(sidecar.bodyText);
	assert.ok(parsed);
	assert.equal(parsed.kind, 'file');
	assert.equal(parsed.locks, undefined);
	assert.equal(
		bucket.operations.put.some((entry) => entry.key === '.__sidecar__/file.txt.json'),
		true,
	);
	const deleteResponse = await handleDelete(new Request('http://example.com/file.txt', { method: 'DELETE' }), bucket);
	assert.equal(deleteResponse.status, 204);
});

test('COPY Depth 0 from implicit directory does not report success', async () => {
	const bucket = createTrackingBucket([createObject('source/readme.txt', { bodyText: 'new' })]);
	const request = new Request('http://example.com/source/', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/dest/',
			Depth: '0',
		},
	});

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 404);
	assert.equal(bucket.objects.has('.__sidecar__/dest.json'), false);
	assert.equal(bucket.objects.has('dest'), false);
});

test('COPY preserves implicit directories without creating sidecars', async () => {
	const bucket = createTrackingBucket([createObject('docs/readme.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/docs/', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/copydocs/',
		},
	});

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 201);
	assert.ok(bucket.objects.has('copydocs/readme.txt'));
	assert.equal(bucket.objects.has('.__sidecar__/copydocs.json'), false);
	assert.equal(bucket.objects.has('copydocs'), false);
});

test('COPY treats sidecar-only destination as existing', async () => {
	const bucket = createTrackingBucket([
		createObject('.__sidecar__/dest.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
		createObject('source/readme.txt', { bodyText: 'new' }),
	]);
	const request = new Request('http://example.com/source/', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/dest/',
		},
	});

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 204);
	assert.ok(bucket.objects.has('dest/readme.txt'));
});

test('file COPY ignores implicit destination for overwrite checks', async () => {
	const bucket = createTrackingBucket([createObject('dest/readme.txt', { bodyText: 'existing' })]);
	const request = new Request('http://example.com/source.txt', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/dest/',
			Overwrite: 'F',
		},
	});
	bucket.objects.set('source.txt', createObject('source.txt', { bodyText: 'new' }));

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 201);
});

test('file COPY accepts a destination under a sidecar-backed parent collection', async () => {
	const bucket = createTrackingBucket();
	await handleMkcol(new Request('http://example.com/parent/', { method: 'MKCOL' }), bucket);
	await handlePut(
		new Request('http://example.com/parent/source.txt', {
			method: 'PUT',
			body: 'data',
		}),
		bucket,
	);

	const response = await handleCopy(
		new Request('http://example.com/parent/source.txt', {
			method: 'COPY',
			headers: {
				Destination: 'http://example.com/parent/copied.txt',
			},
		}),
		bucket,
	);

	assert.equal(response.status, 201);
	assert.equal(response.headers.get('ETag'), '"etag"');
	assert.equal(response.headers.get('Last-Modified'), 'Mon, 01 Jan 2024 00:00:00 GMT');
	assert.equal(bucket.objects.has('parent/copied.txt'), true);
});

test('file COPY rejects stale If-Unmodified-Since when overwriting an existing destination file', async () => {
	const bucket = createTrackingBucket([
		createObject('source.txt', { bodyText: 'new', uploaded: new Date('2024-01-01T00:00:00.000Z') }),
		createObject('dest.txt', { bodyText: 'old', uploaded: new Date('2024-01-02T00:00:00.000Z') }),
	]);
	const request = new Request('http://example.com/source.txt', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/dest.txt',
			'If-Unmodified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT',
		},
	});

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 412);
	assert.equal(bucket.objects.get('dest.txt')?.bodyText, 'old');
});

test('file MOVE ignores implicit destination for overwrite checks', async () => {
	const bucket = createTrackingBucket([createObject('dest/readme.txt', { bodyText: 'existing' })]);
	const request = new Request('http://example.com/source.txt', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/dest/',
			Overwrite: 'F',
		},
	});
	bucket.objects.set('source.txt', createObject('source.txt', { bodyText: 'new' }));

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 201);
});

test('file MOVE accepts a destination under a sidecar-backed parent collection', async () => {
	const bucket = createTrackingBucket();
	await handleMkcol(new Request('http://example.com/parent/', { method: 'MKCOL' }), bucket);
	await handlePut(
		new Request('http://example.com/parent/source.txt', {
			method: 'PUT',
			body: 'data',
		}),
		bucket,
	);

	const response = await handleMove(
		new Request('http://example.com/parent/source.txt', {
			method: 'MOVE',
			headers: {
				Destination: 'http://example.com/parent/moved.txt',
			},
		}),
		bucket,
	);

	assert.equal(response.status, 201);
	assert.equal(response.headers.get('ETag'), '"etag"');
	assert.equal(response.headers.get('Last-Modified'), 'Mon, 01 Jan 2024 00:00:00 GMT');
	assert.equal(bucket.objects.has('parent/moved.txt'), true);
	assert.equal(bucket.objects.has('parent/source.txt'), false);
});

test('file MOVE rejects stale If-Unmodified-Since for the source file', async () => {
	const bucket = createTrackingBucket([
		createObject('source.txt', { bodyText: 'new', uploaded: new Date('2024-01-02T00:00:00.000Z') }),
	]);
	const request = new Request('http://example.com/source.txt', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/dest.txt',
			'If-Unmodified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT',
		},
	});

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 412);
	assert.equal(bucket.objects.has('source.txt'), true);
	assert.equal(bucket.objects.has('dest.txt'), false);
});

test('file MOVE does not delete implicit destination before transfer', async () => {
	const bucket = createTrackingBucket([createObject('dest/readme.txt', { bodyText: 'existing' })]);
	const request = new Request('http://example.com/source.txt', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/dest/',
		},
	});
	bucket.objects.set('source.txt', createObject('source.txt', { bodyText: 'new' }));

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 201);
	assert.ok(bucket.objects.has('dest'));
	assert.equal(bucket.objects.has('dest/readme.txt'), true);
});

test('file COPY ignores sidecar-backed destination for overwrite checks', async () => {
	const bucket = createTrackingBucket([
		createObject('.__sidecar__/dest.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
	]);
	const request = new Request('http://example.com/source.txt', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/dest/',
			Overwrite: 'F',
		},
	});
	bucket.objects.set('source.txt', createObject('source.txt', { bodyText: 'new' }));

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 201);
});

test('file MOVE ignores sidecar-backed destination for overwrite checks', async () => {
	const bucket = createTrackingBucket([
		createObject('.__sidecar__/dest.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
	]);
	const request = new Request('http://example.com/source.txt', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/dest/',
			Overwrite: 'F',
		},
	});
	bucket.objects.set('source.txt', createObject('source.txt', { bodyText: 'new' }));

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 201);
});

test('file MOVE does not delete sidecar-backed destination before transfer', async () => {
	const bucket = createTrackingBucket([
		createObject('.__sidecar__/dest.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
	]);
	const request = new Request('http://example.com/source.txt', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/dest/',
		},
	});
	bucket.objects.set('source.txt', createObject('source.txt', { bodyText: 'new' }));

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 201);
	assert.ok(bucket.objects.has('.__sidecar__/dest.json'));
});

test('MOVE preserves implicit directories without creating sidecars', async () => {
	const bucket = createTrackingBucket([createObject('docs/readme.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/docs/', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/moved/',
		},
	});

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 201);
	assert.ok(bucket.objects.has('moved/readme.txt'));
	assert.equal(bucket.objects.has('.__sidecar__/moved.json'), false);
	assert.equal(bucket.objects.has('moved'), false);
	assert.ok(bucket.operations.delete.includes('docs/readme.txt'));
});

test('COPY migrates legacy directory markers to sidecars', async () => {
	const legacyMetadata = {
		resourcetype: '<collection />',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
	};
	const bucket = createTrackingBucket([
		createObject('docs', { customMetadata: legacyMetadata }),
		createObject('docs/readme.txt', { bodyText: 'hello' }),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'COPY',
		headers: {
			Destination: 'http://example.com/backup/',
		},
	});

	const response = await handleCopy(request, bucket);

	assert.equal(response.status, 201);
	assert.ok(bucket.objects.has('backup/readme.txt'));
	assert.equal(bucket.objects.has('backup'), false);
	const sidecar = bucket.objects.get('.__sidecar__/backup.json');
	assert.ok(sidecar);
	assert.deepStrictEqual(parseDirectorySidecar(sidecar.bodyText), {
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: DISPLAYNAME_PROPERTY },
	});
	assert.ok(bucket.objects.has('docs'));
});

test('MOVE transfers sidecars and cleans legacy markers', async () => {
	const sidecarPayload = serializeDirectorySidecar({
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: DISPLAYNAME_PROPERTY },
	});
	const legacyMetadata = {
		resourcetype: '<collection />',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
	};
	const bucket = createTrackingBucket([
		createObject('docs', { customMetadata: legacyMetadata }),
		createObject('docs/readme.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload }),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/archive/',
		},
	});

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 201);
	assert.equal(bucket.objects.has('docs'), false);
	assert.equal(bucket.objects.has('.__sidecar__/docs.json'), false);
	assert.ok(bucket.operations.delete.includes('docs'));
	assert.ok(bucket.operations.delete.includes('.__sidecar__/docs.json'));
	assert.ok(bucket.objects.has('archive/readme.txt'));
	const sidecar = bucket.objects.get('.__sidecar__/archive.json');
	assert.ok(sidecar);
	assert.deepStrictEqual(parseDirectorySidecar(sidecar.bodyText), {
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: DISPLAYNAME_PROPERTY },
	});
	assert.equal(bucket.objects.has('archive'), false);
});

test('LOCK refresh with empty body and no token on an unlocked resource returns 400', async () => {
	const bucket = createTrackingBucket([createObject('file.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/file.txt', {
		method: 'LOCK',
	});

	const response = await handleLock(request, bucket);

	assert.equal(response.status, 400);
	assert.equal(bucket.objects.has('.__sidecar__/file.txt.json'), false);
});

test('PROPPATCH set on DAV:getetag returns 403 and does not persist the protected property', async () => {
	const sidecarPayload = serializeDirectorySidecar({
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: DISPLAYNAME_PROPERTY },
	});
	const bucket = createTrackingBucket([createObject('.__sidecar__/docs.json', { bodyText: sidecarPayload })]);
	const request = new Request('http://example.com/docs/', {
		method: 'PROPPATCH',
		headers: { 'Content-Type': 'application/xml' },
		body: '<?xml version="1.0" encoding="utf-8"?>\n<propertyupdate xmlns="DAV:"><set><prop><getetag>evil</getetag></prop></set></propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<status>HTTP\/1\.1 403 Forbidden<\/status>/);
	const sidecar = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(sidecar);
	assert.deepStrictEqual(parseDirectorySidecar(sidecar.bodyText), {
		kind: 'directory',
		props: { [DEAD_PROPERTY_KEY]: DISPLAYNAME_PROPERTY },
	});
});

test('PROPFIND with Content-Length over 1MB returns 413', async () => {
	const bucket = createTrackingBucket([createObject('file.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PROPFIND',
		headers: {
			'Content-Type': 'application/xml',
			'Content-Length': String(1024 * 1024 + 1),
		},
	});

	const response = await handlePropfind(request, bucket);

	assert.equal(response.status, 413);
});

test('PUT to an existing collection path returns 409', async () => {
	const bucket = createTrackingBucket([createObject('docs', { customMetadata: { resourcetype: '<collection />' } })]);
	const request = new Request('http://example.com/docs', { method: 'PUT', body: 'x' });

	const response = await handlePut(request, bucket);

	assert.equal(response.status, 409);
});

test('resolveSidecarConfig rejects SIDECAR_PREFIX without a leading dot', () => {
	assert.equal(resolveSidecarConfig({ SIDECAR_PREFIX: 'docs' }).sidecarPrefix, DEFAULT_SIDECAR_PREFIX);
	assert.equal(resolveSidecarConfig({ SIDECAR_PREFIX: '.__sidecar__' }).sidecarPrefix, '.__sidecar__');
	assert.equal(resolveSidecarConfig({}).sidecarPrefix, DEFAULT_SIDECAR_PREFIX);
});

test('PUT to a sidecar-only collection returns 409', async () => {
	const bucket = createTrackingBucket([
		createObject('.__sidecar__/docs.json', {
			bodyText: serializeDirectorySidecar({ kind: 'directory', uploaded: new Date('2024-01-01T00:00:00.000Z') }),
		}),
	]);
	const request = new Request('http://example.com/docs', { method: 'PUT', body: 'x' });

	const response = await handlePut(request, bucket);

	assert.equal(response.status, 409);
});

test('PROPPATCH preserves directory sidecar uploaded timestamp', async () => {
	const original = new Date('2024-01-01T00:00:00.000Z');
	const bucket = createTrackingBucket([
		createObject('.__sidecar__/docs.json', {
			bodyText: serializeDirectorySidecar({ kind: 'directory', uploaded: original }),
		}),
	]);
	const request = new Request('http://example.com/docs/', {
		method: 'PROPPATCH',
		body: '<?xml version="1.0"?><propertyupdate xmlns="DAV:"><set><prop><displayname>Docs</displayname></prop></set></propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const sidecar = parseDirectorySidecar(bucket.objects.get('.__sidecar__/docs.json').bodyText);
	assert.deepStrictEqual(sidecar.uploaded, original);
});

// --- 对抗式审计回归用例 ---

test('UNLOCK with an unknown lock token returns 409 instead of 412', async () => {
	const bucket = createTrackingBucket([createObject('file.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/file.txt', {
		method: 'UNLOCK',
		headers: {
			'Lock-Token': '<urn:uuid:does-not-exist>',
		},
	});

	const response = await handleUnlock(request, bucket);

	assert.equal(response.status, 409);
});

test('PUT with an unrelated Lock-Token header is not rejected with 412', async () => {
	const bucket = createTrackingBucket();
	const request = new Request('http://example.com/new.txt', {
		method: 'PUT',
		headers: {
			'Lock-Token': `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`,
		},
		body: 'data',
	});

	const response = await handlePut(request, bucket);

	assert.equal(response.status, 201);
});

test('MOVE collection with Depth 0 is treated as Depth infinity', async () => {
	const bucket = createTrackingBucket([createObject('docs/readme.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/docs/', {
		method: 'MOVE',
		headers: {
			Destination: 'http://example.com/moved/',
			Depth: '0',
		},
	});

	const response = await handleMove(request, bucket);

	assert.equal(response.status, 201);
	assert.ok(bucket.objects.has('moved/readme.txt'));
	assert.ok(bucket.operations.delete.includes('docs/readme.txt'));
});

test('decodeResourcePath collapses repeated slashes', () => {
	assert.equal(decodeResourcePath('//foo/bar'), 'foo/bar');
	assert.equal(decodeResourcePath('/foo//bar/'), 'foo/bar');
	assert.equal(decodeResourcePath('/foo/bar'), 'foo/bar');
	assert.equal(isReservedWebdavNamespace(decodeResourcePath('//.__sidecar__/docs.json')), true);
});

// --- 修复审查 f1 回归用例 ---

test('PROPPATCH rejects dead property values containing DAV: namespace elements', async () => {
	const bucket = createTrackingBucket([createObject('file.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PROPPATCH',
		headers: { 'Content-Type': 'application/xml' },
		body: '<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><x:custom xmlns:x="http://x/" xmlns:D="DAV:"><D:response><D:href>/injected</D:href></D:response></x:custom></D:prop></D:set></D:propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 400);
	assert.equal(
		Object.keys(bucket.objects.get('file.txt').customMetadata).some((key) => key.startsWith('dead_property:')),
		false,
	);
});

test('PROPPATCH accepts dead property values with non-DAV namespace child elements', async () => {
	const bucket = createTrackingBucket([createObject('file.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PROPPATCH',
		headers: { 'Content-Type': 'application/xml' },
		body: '<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><x:custom xmlns:x="http://x/"><x:extra>text</x:extra></x:custom></D:prop></D:set></D:propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const sidecar = bucket.objects.get('.__sidecar__/file.txt.json');
	assert.ok(sidecar);
	const parsed = parseResourceSidecar(sidecar.bodyText);
	assert.ok(parsed);
	assert.equal(parsed.kind, 'file');
	const stored = Object.entries(parsed.props ?? {}).find(([key]) => key.startsWith('dead_property:'));
	assert.ok(stored);
	assert.match(JSON.stringify(stored[1]), /x:extra/);
	assert.equal(bucket.objects.get('file.txt').customMetadata[stored[0]], undefined);
});

test('PUT with the same unknown token in If and Lock-Token headers returns 412', async () => {
	const bucket = createTrackingBucket();
	const request = new Request('http://example.com/new.txt', {
		method: 'PUT',
		headers: {
			If: '(<urn:uuid:unknown-token>)',
			'Lock-Token': '<urn:uuid:unknown-token>',
		},
		body: 'data',
	});

	const response = await handlePut(request, bucket);

	assert.equal(response.status, 412);
});

test('PROPFIND merges file sidecar props and locks over legacy object metadata', async () => {
	const legacyMetadata = {
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
		lock_records: JSON.stringify([{ ...LOCK_DETAIL_SAMPLE, token: 'legacy-token' }]),
	};
	const sidecarPayload = serializeResourceSidecar({
		kind: 'file',
		props: { [DEAD_PROPERTY_KEY]: SIDECAR_DISPLAYNAME_PROPERTY },
		locks: [{ ...LOCK_DETAIL_SAMPLE, token: 'sidecar-token' }],
	});
	const bucket = createListingBucket([
		createObject('file.txt', { customMetadata: legacyMetadata }),
		createObject('.__sidecar__/file.txt.json', { bodyText: sidecarPayload }),
	]);
	const response = await handlePropfind(
		new Request('http://example.com/file.txt', {
			method: 'PROPFIND',
			headers: { Depth: '0' },
		}),
		bucket,
	);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<displayname[^>]*>Sidecar<\/displayname>/);
	assert.equal(body.includes('Legacy'), false);
	assert.match(body, /sidecar-token/);
	assert.equal(body.includes('legacy-token'), false);
});

test('PROPFIND Depth 1 merges file sidecar props into file entries and hides sidecars', async () => {
	const sidecarPayload = serializeResourceSidecar({
		kind: 'file',
		props: { [DEAD_PROPERTY_KEY]: SIDECAR_DISPLAYNAME_PROPERTY },
	});
	const bucket = createListingBucket([
		createObject('docs/readme.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/docs/readme.txt.json', { bodyText: sidecarPayload }),
	]);
	const response = await handlePropfind(
		new Request('http://example.com/docs/', {
			method: 'PROPFIND',
			headers: { Depth: '1' },
		}),
		bucket,
	);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<href>\/docs\/readme\.txt<\/href>/);
	assert.match(body, /<displayname[^>]*>Sidecar<\/displayname>/);
	assert.equal(body.includes('.__sidecar__'), false);
});

test('COPY file keeps props in destination file sidecar and drops locks', async () => {
	const sidecarPayload = serializeResourceSidecar({
		kind: 'file',
		props: { [DEAD_PROPERTY_KEY]: SIDECAR_DISPLAYNAME_PROPERTY },
		locks: [LOCK_DETAIL_SAMPLE],
	});
	const bucket = createTrackingBucket([
		createObject('source.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/source.txt.json', { bodyText: sidecarPayload }),
	]);
	const response = await handleCopy(
		new Request('http://example.com/source.txt', {
			method: 'COPY',
			headers: { Destination: 'http://example.com/dest.txt' },
		}),
		bucket,
	);

	assert.equal(response.status, 201);
	const destinationSidecar = bucket.objects.get('.__sidecar__/dest.txt.json');
	assert.ok(destinationSidecar);
	const parsed = parseResourceSidecar(destinationSidecar.bodyText);
	assert.ok(parsed);
	assert.equal(parsed.kind, 'file');
	assert.deepStrictEqual(parsed.props, { [DEAD_PROPERTY_KEY]: SIDECAR_DISPLAYNAME_PROPERTY });
	assert.equal(parsed.locks, undefined);
	assert.equal(bucket.objects.get('dest.txt').customMetadata[DEAD_PROPERTY_KEY], undefined);
	assert.ok(bucket.objects.has('.__sidecar__/source.txt.json'));
});

test('MOVE file transfers props and lock roots in destination file sidecar and cleans source sidecar', async () => {
	const sidecarPayload = serializeResourceSidecar({
		kind: 'file',
		props: { [DEAD_PROPERTY_KEY]: SIDECAR_DISPLAYNAME_PROPERTY },
		locks: [{ ...LOCK_DETAIL_SAMPLE, token: 'file-move-token', root: '/source.txt' }],
	});
	const bucket = createTrackingBucket([
		createObject('source.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/source.txt.json', { bodyText: sidecarPayload }),
	]);
	const response = await handleMove(
		new Request('http://example.com/source.txt', {
			method: 'MOVE',
			headers: {
				Destination: 'http://example.com/dest.txt',
				If: '</source.txt> (<urn:uuid:file-move-token>)',
			},
		}),
		bucket,
	);

	assert.equal(response.status, 201);
	assert.equal(bucket.objects.has('source.txt'), false);
	assert.equal(bucket.objects.has('.__sidecar__/source.txt.json'), false);
	const destinationSidecar = bucket.objects.get('.__sidecar__/dest.txt.json');
	assert.ok(destinationSidecar);
	const parsed = parseResourceSidecar(destinationSidecar.bodyText);
	assert.ok(parsed);
	assert.equal(parsed.kind, 'file');
	assert.deepStrictEqual(parsed.props, { [DEAD_PROPERTY_KEY]: SIDECAR_DISPLAYNAME_PROPERTY });
	assert.equal(parsed.locks?.length, 1);
	assert.equal(parsed.locks[0].token, 'file-move-token');
	assert.equal(parsed.locks[0].root, '/dest.txt');
	assert.equal(bucket.objects.get('dest.txt').customMetadata[DEAD_PROPERTY_KEY], undefined);
});

test('DELETE file removes its file sidecar', async () => {
	const sidecarPayload = serializeResourceSidecar({
		kind: 'file',
		props: { [DEAD_PROPERTY_KEY]: SIDECAR_DISPLAYNAME_PROPERTY },
	});
	const bucket = createTrackingBucket([
		createObject('file.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/file.txt.json', { bodyText: sidecarPayload }),
	]);
	const response = await handleDelete(new Request('http://example.com/file.txt', { method: 'DELETE' }), bucket);

	assert.equal(response.status, 204);
	assert.equal(bucket.objects.has('file.txt'), false);
	assert.equal(bucket.objects.has('.__sidecar__/file.txt.json'), false);
});

test('PROPPATCH stores file sidecar metadata inline for list reads', async () => {
	const bucket = createTrackingBucket([createObject('file.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PROPPATCH',
		headers: { 'Content-Type': 'application/xml' },
		body: '<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><x:label xmlns:x="http://x/">Inline</x:label></D:prop></D:set></D:propertyupdate>',
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const sidecar = bucket.objects.get('.__sidecar__/file.txt.json');
	assert.ok(sidecar);
	assert.ok(typeof sidecar.customMetadata[SIDECAR_INLINE_METADATA_KEY] === 'string');
	assert.deepStrictEqual(
		parseResourceSidecar(sidecar.customMetadata[SIDECAR_INLINE_METADATA_KEY]),
		parseResourceSidecar(sidecar.bodyText),
	);
});

test('PROPFIND Depth 1 reads inline sidecar metadata without fetching the sidecar body', async () => {
	const inlineSidecar = serializeResourceSidecar({
		kind: 'file',
		props: { [DEAD_PROPERTY_KEY]: SIDECAR_DISPLAYNAME_PROPERTY },
	});
	const bucket = createListingBucket([
		createObject('docs/readme.txt', { bodyText: 'hello' }),
		createObject('.__sidecar__/docs/readme.txt.json', {
			bodyText: '{invalid',
			customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: inlineSidecar },
		}),
	]);
	const originalGet = bucket.get;
	bucket.get = async (key, options) => {
		if (key === '.__sidecar__/docs/readme.txt.json') {
			throw new Error('inline sidecar should not be fetched');
		}
		return originalGet(key, options);
	};

	const response = await handlePropfind(
		new Request('http://example.com/docs/', {
			method: 'PROPFIND',
			headers: { Depth: '1' },
		}),
		bucket,
	);

	assert.equal(response.status, 207);
	const body = await response.text();
	assert.match(body, /<displayname[^>]*>Sidecar<\/displayname>/);
});

test('writes oversized sidecars without inline metadata and falls back to the body', async () => {
	const oversizedValue = 'x'.repeat(5000);
	const bucket = createTrackingBucket([createObject('file.txt', { bodyText: 'hello' })]);
	const request = new Request('http://example.com/file.txt', {
		method: 'PROPPATCH',
		headers: { 'Content-Type': 'application/xml' },
		body: `<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><x:big xmlns:x="http://x/">${oversizedValue}</x:big></D:prop></D:set></D:propertyupdate>`,
	});

	const response = await handleProppatch(request, bucket);

	assert.equal(response.status, 207);
	const sidecarKey = '.__sidecar__/file.txt.json';
	const sidecar = bucket.objects.get(sidecarKey);
	assert.ok(sidecar);
	assert.ok(sidecar.bodyText.length > 4096);
	assert.equal(sidecar.customMetadata[SIDECAR_INLINE_METADATA_KEY], undefined);
	const state = await readResourceSidecarState(bucket, sidecarKey);
	assert.equal(state.exists, true);
	assert.equal(state.sidecar?.kind, 'file');
	assert.match(JSON.stringify(state.sidecar?.props), /x{100}/);
});

test('PROPFIND Depth infinity scans objects and sidecars recursively and merges metadata', async () => {
	const inlineSidecar = (payload) => {
		const serialized = serializeResourceSidecar(payload);
		return {
			bodyText: serialized,
			customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: serialized },
		};
	};
	const docsSidecar = serializeResourceSidecar({
		kind: 'directory',
		props: {
			[DEAD_PROPERTY_KEY]: { ...SIDECAR_DISPLAYNAME_PROPERTY, valueXml: 'DocsSidecar' },
		},
		locks: [{ ...LOCK_DETAIL_SAMPLE, token: '{{SECRET_dirsidecarlocktoken}}' }],
	});
	const readmeSidecar = serializeResourceSidecar({
		kind: 'file',
		props: {
			[DEAD_PROPERTY_KEY]: { ...SIDECAR_DISPLAYNAME_PROPERTY, valueXml: 'FileSidecar' },
		},
		locks: [{ ...LOCK_DETAIL_SAMPLE, token: '{{SECRET_filesidecarlocktoken}}' }],
	});
	const objects = [
		createObject('docs/readme.txt', {
			bodyText: 'hello',
			customMetadata: { [DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY) },
		}),
		createObject('docs/deep/file.txt', { bodyText: 'deep' }),
		createObject('docs/stale.txt', {
			bodyText: 'stale',
			customMetadata: {
				[DEAD_PROPERTY_KEY]: JSON.stringify({ ...DISPLAYNAME_PROPERTY, valueXml: 'StaleLegacy' }),
			},
		}),
		createObject('.__sidecar__/docs.json', {
			bodyText: docsSidecar,
			customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: docsSidecar },
		}),
		createObject('.__sidecar__/docs/readme.txt.json', {
			bodyText: readmeSidecar,
			customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: readmeSidecar },
		}),
		createObject(
			'.__sidecar__/docs/stale.txt.json',
			inlineSidecar({
				kind: 'directory',
				props: {
					[DEAD_PROPERTY_KEY]: { ...SIDECAR_DISPLAYNAME_PROPERTY, valueXml: 'StaleDir' },
				},
			}),
		),
		createObject('.__sidecar__/empty.json', inlineSidecar({ kind: 'directory' })),
		createObject('.__sidecar__/orphan.txt.json', inlineSidecar({ kind: 'file' })),
		createObject('.__sidecar__/nested/orphan.json', { bodyText: JSON.stringify({ kind: 'directory' }) }),
	].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
	const bucket = createListingBucket(objects);
	const listCalls = [];
	const originalList = bucket.list;
	bucket.list = async (options = {}) => {
		listCalls.push(options);
		return originalList(options);
	};
	const originalGet = bucket.get;
	let sidecarGets = 0;
	bucket.get = async (key, options) => {
		if (key.startsWith('.__sidecar__/')) {
			sidecarGets++;
			throw new Error(`unexpected sidecar fetch: ${key}`);
		}
		return originalGet(key, options);
	};

	const response = await handlePropfind(
		new Request('http://example.com/', {
			method: 'PROPFIND',
			headers: { Depth: 'infinity' },
		}),
		bucket,
	);

	assert.equal(response.status, 207);
	assert.equal(listCalls.length, 2);
	assert.deepStrictEqual(listCalls.map((options) => options.prefix).sort(), ['', '.__sidecar__/']);
	assert.ok(listCalls.every((options) => options.delimiter === undefined));
	assert.equal(sidecarGets, 0);
	const body = await response.text();
	for (const href of [
		'/docs/',
		'/docs/readme.txt',
		'/docs/deep/',
		'/docs/deep/file.txt',
		'/docs/stale.txt',
		'/empty/',
	]) {
		assert.match(body, new RegExp(`<href>${href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</href>`));
	}
	assert.match(body, /DocsSidecar/);
	assert.match(body, /FileSidecar/);
	assert.match(body, /dirsidecarlocktoken/);
	assert.match(body, /filesidecarlocktoken/);
	assert.doesNotMatch(body, /<displayname[^>]*>Legacy<\/displayname>/);
	assert.match(body, /StaleLegacy/);
	assert.equal(body.includes('StaleDir'), false);
	assert.equal(body.includes('.__sidecar__'), false);
	assert.equal(body.includes('/nested/'), false);
	assert.equal(body.includes('/orphan.txt'), false);
});

test('PROPFIND Depth infinity returns 507 past the entry cap', async () => {
	const objects = [];
	for (let index = 0; index < 5001; index++) {
		objects.push(createObject(`file-${String(index).padStart(4, '0')}.txt`, { bodyText: 'x' }));
	}
	const bucket = createListingBucket(objects);

	const response = await handlePropfind(
		new Request('http://example.com/', {
			method: 'PROPFIND',
			headers: { Depth: 'infinity' },
		}),
		bucket,
	);

	assert.equal(response.status, 507);
});
