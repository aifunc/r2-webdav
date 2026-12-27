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
	readResourceSidecarState,
	SIDECAR_INLINE_METADATA_KEY,
} from '../src/domain/directories.js';
import { resolveResource } from '../src/domain/storage.js';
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

for (const withSidecar of [false, true]) {
	test(`resolveResource reads directory properties and locks from ${withSidecar ? 'the sidecar' : 'the legacy marker'}`, async () => {
		const customMetadata = {
			resourcetype: '<collection />',
			project: 'kept',
			[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
			lock_records: JSON.stringify([LOCK_DETAIL_SAMPLE]),
		};
		const marker = createObject('docs', { customMetadata: { ...customMetadata } });
		const objects = [marker];
		if (withSidecar) {
			const bodyText = serializeDirectorySidecar({
				kind: 'directory',
				props: { [CUSTOM_DEAD_PROPERTY_KEY]: CUSTOM_DEAD_PROPERTY },
				locks: [],
			});
			objects.push(createObject('.__sidecar__/docs.json', { bodyText }));
		}
		const resolved = await resolveResource(createListingBucket(objects), 'docs');
		assert.equal(resolved.isCollection, true);
		assert.deepEqual(
			resolved.object.customMetadata,
			withSidecar
				? {
						resourcetype: '<collection />',
						project: 'kept',
						[CUSTOM_DEAD_PROPERTY_KEY]: JSON.stringify(CUSTOM_DEAD_PROPERTY),
					}
				: customMetadata,
		);
		assert.deepEqual(marker.customMetadata, customMetadata);
	});
}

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

let objectVersion = 0;
function createObject(key, options = {}) {
	const etag = options.etag ?? 'etag';
	return {
		key,
		version: String(++objectVersion),
		size: options.size ?? new TextEncoder().encode(options.bodyText ?? '').byteLength,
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
				version: object.version,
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

test('GET listing reads only sidecars needed to decide membership, not metadata for known paths', async () => {
	const bucket = createListingBucket([
		createObject('docs/report'),
		createObject('docs/sub/child'),
		createObject('.__sidecar__/docs/report.json', { bodyText: '{"kind":"directory"}' }),
		createObject('.__sidecar__/docs/sub.json', { bodyText: '{"kind":"directory"}' }),
		createObject('.__sidecar__/docs/empty.json', { bodyText: '{"kind":"directory"}' }),
		createObject('.__sidecar__/docs/orphan.json', { bodyText: '{"kind":"file"}' }),
	]);
	const reads = [];
	const get = bucket.get;
	bucket.get = (key) => {
		reads.push(key);
		return get(key);
	};
	const response = await handleGet(new Request('http://example.com/docs/'), bucket);
	assert.equal(response.status, 200);
	const html = await response.text();
	assert.match(html, /href="\/docs\/report"/);
	assert.match(html, /href="\/docs\/sub\/"/);
	assert.match(html, /href="\/docs\/empty\/"/);
	assert.doesNotMatch(html, /orphan/);
	assert.deepEqual(reads.sort(), [
		'.__sidecar__/docs.json',
		'.__sidecar__/docs/empty.json',
		'.__sidecar__/docs/orphan.json',
	]);
});

test('directory reads use listing evidence for implicit paths without probing the same prefixes first', async () => {
	for (const depth of [undefined, '1', 'infinity']) {
		for (const key of [
			'docs/sub/file',
			'.meta/docs/empty.json',
			'.meta/docs/orphan.json',
			'.meta/docs/.move-pending',
		]) {
			const bucket = createListingBucket([
				createObject(key, { bodyText: key.includes('orphan') ? '{"kind":"file"}' : '{"kind":"directory"}' }),
			]);
			const scans = [];
			const list = bucket.list;
			bucket.list = (options) => {
				scans.push(options.prefix);
				return list(options);
			};
			const request = new Request(
				'http://example.com/docs/',
				depth ? { method: 'PROPFIND', headers: { Depth: depth } } : {},
			);
			const response = await (depth ? handlePropfind : handleGet)(request, bucket, { sidecarPrefix: '.meta' });
			assert.equal(response.status, key.endsWith('.move-pending') ? 404 : depth ? 207 : 200);
			const body = await response.text();
			assert.doesNotMatch(body, /orphan|move-pending/);
			if (key.includes('empty')) assert.match(body, /\/docs\/empty\//);
			assert.deepEqual(scans, ['docs/', '.meta/docs/']);
		}
	}
});

test('a shallow prefix leading only to internal storage does not establish a collection', async () => {
	const config = { sidecarPrefix: '.private/meta/tree' };
	for (const depth of [undefined, '1', 'infinity']) {
		for (const visible of [false, true]) {
			const objects = [createObject('.private/meta/tree/other.json')];
			if (visible) objects.push(createObject('.private/meta/report'));
			const bucket = createListingBucket(objects);
			const request = new Request(
				'http://example.com/.private/',
				depth ? { method: 'PROPFIND', headers: { Depth: depth } } : {},
			);
			const response = await (depth ? handlePropfind : handleGet)(request, bucket, config);
			assert.equal(response.status, visible ? (depth ? 207 : 200) : 404);
			const text = await response.text();
			if (visible) assert.match(text, /\/\.private\/meta\//);
			assert.doesNotMatch(text, /tree|other\.json/);
		}
	}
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

test('root listings retain the parent of an empty directory after deleting its last ordinary file', async () => {
	const bucket = createTrackingBucket([createObject('p/file')]);
	const mkcol = await handleMkcol(new Request('http://example.com/p/empty/', { method: 'MKCOL' }), bucket);
	assert.equal(mkcol.status, 201);
	const deleted = await handleDelete(new Request('http://example.com/p/file', { method: 'DELETE' }), bucket);
	assert.equal(deleted.status, 204);
	assert.match(await (await handleGet(new Request('http://example.com/p/'), bucket)).text(), /href="\/p\/empty\/"/);

	const html = await handleGet(new Request('http://example.com/'), bucket);
	assert.equal(html.status, 200);
	assert.match(await html.text(), /href="\/p\/"/);
	for (const depth of ['1', 'infinity']) {
		const response = await handlePropfind(
			new Request('http://example.com/', { method: 'PROPFIND', headers: { Depth: depth } }),
			bucket,
		);
		assert.equal(response.status, 207);
		assert.deepEqual(
			Array.from((await response.text()).matchAll(/<href>(.*?)<\/href>/g), (match) => match[1]),
			depth === '1' ? ['/', '/p/'] : ['/', '/p/', '/p/empty/'],
		);
	}
});

test('only a valid, unshadowed directory establishes missing ancestors in listings', async () => {
	const config = { sidecarPrefix: '.private/meta' };
	const directory = '{"kind":"directory"}';
	const sidecar = (path, bodyText = directory) => createObject(`${config.sidecarPrefix}/${path}.json`, { bodyText });
	const bucket = createListingBucket([
		createObject('.private/meta/pending/.move-pending'),
		createObject('.private/meta/replay/.file-removed'),
		sidecar('.private/meta/internal'),
		sidecar('orphan', '{"kind":"file"}'),
		sidecar('missing/file', '{"kind":"file"}'),
		sidecar('bad/data', '{'),
		sidecar('empty/data', ''),
		sidecar('invalid/no-kind', '{}'),
		sidecar('dots/../child'),
		sidecar('slashes//child'),
		sidecar('backslash/bad\\child'),
		sidecar('visible/deep/empty'),
		sidecar('visible/deep/second'),
		createObject('file'),
		createObject('folder/file'),
		sidecar('file/hidden/child'),
		sidecar('folder/file/hidden/child'),
	]);
	const get = bucket.get;
	bucket.get = (key) => {
		assert.doesNotMatch(key, /\/hidden\//);
		return get(key);
	};
	const html = await handleGet(new Request('http://example.com/'), bucket, config);
	assert.deepEqual(Array.from((await html.text()).matchAll(/href="(\/[^" ]+)"/g), (match) => match[1]).sort(), [
		'/file',
		'/folder/',
		'/visible/',
	]);
	for (const depth of ['1', 'infinity']) {
		const response = await handlePropfind(
			new Request('http://example.com/', { method: 'PROPFIND', headers: { Depth: depth } }),
			bucket,
			config,
		);
		assert.equal(response.status, 207);
		const expected = ['/', '/file', '/folder/', '/visible/'];
		if (depth === 'infinity')
			expected.push('/folder/file', '/visible/deep/', '/visible/deep/empty/', '/visible/deep/second/');
		assert.deepEqual(
			Array.from((await response.text()).matchAll(/<href>(.*?)<\/href>/g), (match) => match[1]).sort(),
			expected.sort(),
		);
	}
});

test('shallow listings probe unknown sidecar subtrees together and skip ordinary subtrees', async () => {
	const directory = '{"kind":"directory"}';
	const known = Array.from({ length: 40 }, (_, i) => `dir-${i}`);
	const legacy = Array.from({ length: 7 }, (_, i) => `legacy-${i}`);
	for (const count of [0, 32]) {
		const bucket = createListingBucket([
			...known.map((key) => createObject(`${key}/file`)),
			...legacy.map((key) => createObject(getDirectorySidecarKey(key), { bodyText: directory })),
			...[...known, ...legacy].map((key) =>
				createObject(getDirectorySidecarKey(`${key}/child`), { bodyText: directory }),
			),
			...Array.from({ length: count }, (_, i) =>
				createObject(getDirectorySidecarKey(`parent-${i}/nested/empty`), {
					customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: directory },
				}),
			),
		]);
		const list = bucket.list;
		const scans = [];
		bucket.list = (options) => {
			scans.push(options.prefix);
			return list(options);
		};
		const get = bucket.get;
		const reads = [];
		bucket.get = (key) => {
			reads.push(key);
			return get(key);
		};
		const response = await handleGet(new Request('http://example.com/'), bucket);
		assert.equal(response.status, 200);
		assert.equal((await response.text()).match(/href="\//g).length, known.length + legacy.length + count);
		assert.deepEqual(
			reads,
			legacy.map((key) => getDirectorySidecarKey(key)),
		);
		assert.deepEqual(scans, count ? ['', '.__sidecar__/', '.__sidecar__/'] : ['', '.__sidecar__/']);
	}
});

test('shallow listings follow paginated prefixes and stop on the first confirmed directory page', async () => {
	const prefix = '.meta/scope/';
	const child = `${prefix}p/`;
	const orphan = createObject(`${child}file.json`, { bodyText: '{"kind":"file"}' });
	const leaf = createObject(`${child}nested/empty.json`, { bodyText: '{"kind":"directory"}' });
	const bucket = createListingBucket([orphan, leaf]);
	const scans = [];
	bucket.list = async (options) => {
		scans.push([options.prefix, options.cursor]);
		if (options.prefix === 'scope/') return { objects: [], truncated: false };
		if (options.prefix === prefix) {
			assert.equal(options.delimiter, '/');
			return options.cursor
				? { objects: [], delimitedPrefixes: [child], truncated: false }
				: { objects: [createObject(`${prefix}.move-pending`)], truncated: true, cursor: 'child' };
		}
		assert.equal(options.prefix, child);
		assert.equal(options.delimiter, undefined);
		assert.notEqual(options.cursor, 'past-proof');
		return options.cursor
			? { objects: [leaf], truncated: true, cursor: 'past-proof' }
			: { objects: [orphan], truncated: true, cursor: 'leaf' };
	};
	const response = await handlePropfind(
		new Request('http://example.com/scope/', { method: 'PROPFIND', headers: { Depth: '1' } }),
		bucket,
		{ sidecarPrefix: '.meta' },
	);
	assert.equal(response.status, 207);
	assert.deepEqual(
		Array.from((await response.text()).matchAll(/<href>(.*?)<\/href>/g), (match) => match[1]),
		['/scope/', '/scope/p/'],
	);
	assert.deepEqual(scans, [
		['scope/', undefined],
		[prefix, undefined],
		[prefix, 'child'],
		[child, undefined],
		[child, 'leaf'],
	]);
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

test('PROPFIND uses object fields without reading file sidecars, but still resolves virtual directories and locks', async () => {
	const bucket = createListingBucket([
		createObject('report', { etag: 'current', size: 42 }),
		createObject('.__sidecar__/report.json', {
			bodyText: JSON.stringify({ kind: 'file', locks: [{ ...LOCK_DETAIL_SAMPLE, token: 'report-lock' }] }),
		}),
		createObject('.__sidecar__/empty.json', { bodyText: '{"kind":"directory"}' }),
		createObject('.__sidecar__/missing.json', { bodyText: '{"kind":"file"}' }),
	]);
	const get = bucket.get;
	let fileReads = 0;
	bucket.get = (key) => {
		if (key === '.__sidecar__/report.json') fileReads++;
		return get(key);
	};
	async function query(path, depth, properties) {
		const request = new Request(`http://example.com/${path}`, {
			method: 'PROPFIND',
			headers: { Depth: depth },
			body: `<propfind xmlns="DAV:"><prop>${properties}</prop></propfind>`,
		});
		const response = await handlePropfind(request, bucket);
		assert.equal(response.status, 207);
		return response.text();
	}
	for (const depth of ['0', '1', 'infinity']) {
		const xml = await query(depth === '0' ? 'report' : '', depth, '<getetag/><getcontentlength/><resourcetype/>');
		assert.match(xml, /<getetag>&quot;current&quot;<\/getetag>/);
		assert.match(xml, /<getcontentlength>42<\/getcontentlength>/);
		if (depth !== '0') assert.match(xml, /<href>\/empty\/<\/href>/);
		assert.doesNotMatch(xml, /\/missing/);
	}
	assert.equal(fileReads, 0);
	assert.match(await query('', '1', '<getetag/><lockdiscovery/>'), /report-lock/);
	assert.equal(fileReads, 1);
});

test('PROPFIND discovers applicable local and inherited locks even through a shadowed collection', async (t) => {
	const now = Date.now();
	t.mock.method(Date, 'now', () => now);
	const parent = {
		...LOCK_DETAIL_SAMPLE,
		scope: 'shared',
		token: 'parent',
		timeout: 'Infinite',
		expiresAt: now + 42000,
	};
	const bucket = createListingBucket([
		createObject('a b', { customMetadata: { lock_records: JSON.stringify([{ ...parent, token: 'shadow' }]) } }),
		createObject('.__sidecar__/a b.json', {
			bodyText: JSON.stringify({
				kind: 'directory',
				locks: [parent, { ...parent, token: 'shallow', depth: '0' }, { ...parent, token: 'expired', expiresAt: now }],
			}),
		}),
		createObject('a b/implicit/file', {
			customMetadata: { lock_records: JSON.stringify([{ ...parent, token: 'local', depth: '0' }]) },
		}),
	]);
	for (const query of ['<prop><lockdiscovery/></prop>', '<allprop/>']) {
		const response = await handlePropfind(
			new Request('http://example.com/a%20b/implicit/file', {
				method: 'PROPFIND',
				headers: { Depth: '0' },
				body: `<propfind xmlns="DAV:">${query}</propfind>`,
			}),
			bucket,
		);
		assert.equal(response.status, 207);
		const xml = await response.text();
		assert.equal(xml.match(/<activelock>/g)?.length, 2);
		assert.match(xml, /<depth>infinity<\/depth>.*Second-42.*urn:uuid:parent.*<lockroot><href>\/a%20b\/<\/href>/);
		assert.match(xml, /<depth>0<\/depth>.*urn:uuid:local.*<lockroot><href>\/a%20b\/implicit\/file<\/href>/);
		assert.doesNotMatch(xml, /shadow|shallow|expired|Infinite/);
	}
});

test('PROPFIND inherits root and nested locks from the listing without per-entry lookups', async () => {
	const deep = { ...LOCK_DETAIL_SAMPLE, scope: 'shared', token: 'deep' };
	const room = JSON.stringify({ kind: 'directory', locks: [deep, { ...deep, token: 'shallow', depth: '0' }] });
	const bucket = createTrackingBucket([
		createObject('docs/other'),
		createObject('docs/room/inner/file'),
		createObject('docs/room/inner/file-b'),
		createObject('.__sidecar__/docs/room.json', {
			bodyText: room,
			customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: room },
		}),
	]);
	const lock = await handleLock(
		new Request('http://example.com/', {
			method: 'LOCK',
			headers: { Depth: 'infinity' },
			body: '<lockinfo xmlns="DAV:"><lockscope><shared/></lockscope><locktype><write/></locktype></lockinfo>',
		}),
		bucket,
	);
	assert.equal(lock.status, 201);
	const reads = [];
	for (const op of ['head', 'get']) {
		const read = bucket[op];
		bucket[op] = (key) => {
			reads.push(key);
			return read(key);
		};
	}
	async function query(path, depth, mode) {
		reads.length = 0;
		const response = await handlePropfind(
			new Request(`http://example.com/${path}`, {
				method: 'PROPFIND',
				headers: { Depth: depth },
				body: `<propfind xmlns="DAV:">${mode}</propfind>`,
			}),
			bucket,
		);
		assert.equal(response.status, 207);
		return response.text();
	}
	const xml = await query('', 'infinity', '<allprop/>');
	assert.equal(xml.match(/<lockroot><href>\/<\/href>/g)?.length, 7);
	assert.equal(xml.match(/urn:uuid:deep/g)?.length, 4);
	assert.equal(xml.match(/urn:uuid:shallow/g)?.length, 1);
	assert.equal(xml.match(/<lockroot><href>\/docs\/room\/<\/href>/g)?.length, 5);
	assert.deepEqual(reads, []);
	const children = await query('docs/', '1', '<prop><lockdiscovery/></prop>');
	assert.equal(children.match(/<lockroot><href>\/<\/href>/g)?.length, 3);
	assert.deepEqual(reads, ['docs', '.__sidecar__/docs.json', '.__sidecar__/.json']);
	for (const mode of [
		'<prop><getetag/><getlastmodified/><getcontentlength/><resourcetype/></prop>',
		'<propname/>',
		'<prop><displayname/><lockdiscovery xmlns="urn:other"/></prop>',
	]) {
		assert.doesNotMatch(await query('docs/', 'infinity', mode), /<activelock>/);
		assert.deepEqual(reads, ['docs', '.__sidecar__/docs.json']);
	}
});

test('PROPFIND resolves only named properties, keeping namespaces and missing properties separate', async () => {
	const file = createObject('file.txt', {
		customMetadata: { [CUSTOM_DEAD_PROPERTY_KEY]: JSON.stringify(CUSTOM_DEAD_PROPERTY) },
	});
	let timestampReads = 0;
	file.uploaded.toISOString = () => {
		timestampReads++;
		return '2024-01-01T00:00:00.000Z';
	};
	const response = await handlePropfind(
		new Request('http://example.com/file.txt', {
			method: 'PROPFIND',
			headers: { Depth: '0' },
			body: '<propfind xmlns="DAV:" xmlns:x="urn:example"><prop><getetag/><x:custom/><x:getetag/><missing/></prop></propfind>',
		}),
		createListingBucket([file]),
	);
	assert.equal(response.status, 207);
	const xml = await response.text();
	assert.match(xml, /<getetag>&quot;etag&quot;<\/getetag>[\s\S]+LegacyCustom[\s\S]+200 OK/);
	assert.match(xml, /200 OK[\s\S]+getetag[\s\S]+missing[\s\S]+404 Not Found/);
	assert.doesNotMatch(xml, /creationdate|lockdiscovery/);
	assert.equal(timestampReads, 0);
});

test('PROPFIND propname lists available properties without formatting timestamps or returning values', async () => {
	const file = createObject('file.txt', {
		customMetadata: { [CUSTOM_DEAD_PROPERTY_KEY]: JSON.stringify(CUSTOM_DEAD_PROPERTY) },
	});
	let timestampReads = 0;
	file.uploaded.toUTCString = () => {
		timestampReads++;
		return 'Mon, 01 Jan 2024 00:00:00 GMT';
	};
	const response = await handlePropfind(
		new Request('http://example.com/file.txt', {
			method: 'PROPFIND',
			body: '<propfind xmlns="DAV:"><propname/></propfind>',
		}),
		createListingBucket([file]),
	);
	assert.equal(response.status, 207);
	const xml = await response.text();
	assert.match(xml, /<getlastmodified><\/getlastmodified>/);
	assert.match(xml, /<lockdiscovery><\/lockdiscovery>/);
	assert.match(xml, /custom/);
	assert.doesNotMatch(xml, /getcontentlanguage|getcontenttype|LegacyCustom|&quot;etag/);
	assert.equal(timestampReads, 0);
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
		project: 'keep',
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
	assert.deepEqual(updatedObject.customMetadata, { resourcetype: '<collection />', project: 'keep' });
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

test('file PROPPATCH preserves a same-name directory and its properties', async () => {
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

	assert.equal(response.status, 409);
	assert.deepEqual(bucket.operations, { put: [], delete: [] });
	assert.equal(bucket.objects.get('.__sidecar__/file.txt.json').bodyText, sidecarPayload);
	assert.equal(bucket.objects.get('file.txt').bodyText, 'hello');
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

for (const method of ['MOVE', 'DELETE']) {
	test(`${method} reuses the checked descendant keys of implicit directories under a custom prefix`, async () => {
		for (const files of [[], [createObject('docs/file', { bodyText: 'content' })]]) {
			const bucket = createTrackingBucket([
				...files,
				createObject('.meta/docs/empty.json', { bodyText: '{"kind":"directory"}' }),
				createObject('.meta/docs/internal'),
				createObject('docs-copy/keep'),
			]);
			const list = bucket.list;
			const scans = [];
			bucket.list = (options) => {
				if (options.prefix?.endsWith('docs/')) scans.push(options.prefix);
				return list(options);
			};
			const request = new Request('http://example.com/docs/', { method, headers: { Destination: '/moved/' } });
			const handler = method === 'MOVE' ? handleMove : handleDelete;
			const response = await handler(request, bucket, { sidecarPrefix: '.meta' });
			assert.equal(response.status, method === 'MOVE' ? 201 : 204);
			assert.ok(bucket.objects.has('docs-copy/keep') && bucket.objects.has('.meta/docs/internal'));
			assert.ok(!bucket.objects.has('docs/file') && !bucket.objects.has('.meta/docs/empty.json'));
			assert.equal(bucket.objects.has('.meta/moved/empty.json'), method === 'MOVE');
			assert.deepEqual(scans, ['docs/', '.meta/docs/']);
		}
	});
}

test('recursive operations never count or transfer the internal tree beneath a multi-segment prefix', async () => {
	const config = { sidecarPrefix: '.private/meta' };
	for (const [method, handler] of [
		['DELETE', handleDelete],
		['MOVE', handleMove],
		['COPY', handleCopy],
	]) {
		for (const visible of [false, true]) {
			const internal = createObject('.private/meta/other.json', { bodyText: '{"kind":"directory"}' });
			const reserved = [
				internal,
				createObject('.private/meta/.private/meta.json', { bodyText: '{"kind":"directory"}' }),
				createObject('.private/meta/.private/meta/hidden.json', { bodyText: '{"kind":"directory"}' }),
				createObject('.private/meta/.private/meta/.file-removed'),
				createObject('.private/meta/.private/meta/.move-pending'),
			];
			const bucket = createTrackingBucket(visible ? [...reserved, createObject('.private/report')] : reserved);
			assert.equal(!!(await resolveResource(bucket, '.private', config)), visible);
			const request = new Request('http://example.com/.private/', { method, headers: { Destination: '/dest/' } });
			const response = await handler(request, bucket, config);
			assert.equal(response.status, visible ? (method === 'DELETE' ? 204 : 201) : 404, method);
			const expected = reserved.map(({ key }) => key);
			if (visible && method === 'COPY') expected.push('.private/report');
			if (visible && method !== 'DELETE') expected.push('dest/report');
			assert.deepEqual([...bucket.objects.keys()].sort(), expected.sort(), method);
		}
	}
});

test('recursive transfers reject descendants mapped into the reserved namespace before any write', async () => {
	for (const [method, handler] of [
		['MOVE', handleMove],
		['COPY', handleCopy],
	]) {
		const bucket = createTrackingBucket([createObject('docs/meta/other.json'), createObject('docs/visible')]);
		const request = new Request('http://example.com/docs/', { method, headers: { Destination: '/.private/' } });
		const response = await handler(request, bucket, { sidecarPrefix: '.private/meta' });
		assert.equal(response.status, 409);
		assert.deepEqual(bucket.operations, { put: [], delete: [] });
	}
});

test('DELETE checks locks past the first batch before deleting any objects and preserves private keys', async () => {
	const config = { sidecarPrefix: '.private/meta' };
	const bucket = createTrackingBucket([
		...Array.from({ length: 1001 }, (_, index) => createObject(`.private/${index}`)),
		createObject('.private/meta/other.json'),
		createObject('.private/meta/.private/meta/hidden.json'),
		createObject('.private/meta/.private/meta/.file-removed'),
		createObject('.private/meta/.private/sub.json', {
			bodyText: JSON.stringify({ kind: 'directory', locks: [LOCK_DETAIL_SAMPLE] }),
		}),
	]);
	const list = bucket.list;
	bucket.list = async (options) => {
		const page = await list(options);
		const objects = page.objects
			.filter((object) => !options.cursor || object.key > options.cursor)
			.sort((a, b) => (a.key < b.key ? -1 : 1));
		return { objects: objects.slice(0, 1000), cursor: objects[999]?.key, truncated: objects.length > 1000 };
	};
	const remove = bucket.delete;
	bucket.delete = (keys) => {
		assert.ok([].concat(keys).length <= 1000);
		return remove(keys);
	};
	const request = new Request('http://example.com/.private/', { method: 'DELETE' });
	assert.equal((await handleDelete(request, bucket, config)).status, 423);
	assert.deepEqual(bucket.operations.delete, []);
	bucket.objects.delete('.private/meta/.private/sub.json');
	assert.equal((await handleDelete(request, bucket, config)).status, 204);
	assert.deepEqual(
		[...bucket.objects.keys()],
		[
			'.private/meta/other.json',
			'.private/meta/.private/meta/hidden.json',
			'.private/meta/.private/meta/.file-removed',
		],
	);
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

test('MOVE replaces a matching file without deleting it and prunes only obsolete destination keys', async () => {
	const bucket = createTrackingBucket([
		createObject('dest/readme.txt', { bodyText: 'existing' }),
		createObject('dest/obsolete.txt', { bodyText: 'old' }),
		createObject('.__sidecar__/dest/old.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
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
	assert.ok(!bucket.operations.delete.includes('dest/readme.txt'));
	assert.deepEqual([...bucket.objects.keys()], ['dest/readme.txt']);
});

test('retrying MOVE after a failed second delete cannot replace 1000 files with the remaining empty collection', async () => {
	const config = { sidecarPrefix: '.meta' };
	const bucket = createTrackingBucket([
		createObject('.meta/source.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
		...Array.from({ length: 1000 }, (_, i) => createObject(`source/${i}`, { bodyText: `data-${i}` })),
	]);
	const move = (store, headers = {}) =>
		handleMove(
			new Request('http://example.com/source/', {
				method: 'MOVE',
				headers: { Destination: '/dest/', ...headers },
			}),
			store,
			config,
		);
	const remove = bucket.delete;
	bucket.delete = async (keys) => {
		if ([].concat(keys).includes('.meta/source.json')) throw new Error('second delete failed');
		await remove(keys);
	};
	await assert.rejects(move(bucket), /second delete failed/);
	assert.ok(bucket.objects.has('.meta/source.json'));
	assert.equal([...bucket.objects.keys()].filter((key) => key.startsWith('source/')).length, 0);
	// Model a retry in another isolate: only the contents of R2 survive.
	const retry = createTrackingBucket([...bucket.objects.values()]);
	const list = retry.list;
	const prefixes = [];
	retry.list = async (options) => {
		prefixes.push(options.prefix);
		return list(options);
	};
	assert.equal((await move(retry, { Overwrite: 'F' })).status, 412);
	assert.equal((await move(retry)).status, 409);
	assert.ok(!prefixes.includes('dest/') && !prefixes.includes('.meta/dest/'), 'no target scan on blocked MOVE');
	for (const depth of ['infinity', '0']) {
		const copy = new Request('http://example.com/source/', {
			method: 'COPY',
			headers: { Destination: '/dest/', Depth: depth },
		});
		assert.equal((await handleCopy(copy, retry, config)).status, 409, `COPY Depth: ${depth}`);
	}
	assert.deepEqual(retry.operations, { put: [], delete: [] });
	for (let i = 0; i < 1000; i++) assert.equal(retry.objects.get(`dest/${i}`)?.bodyText, `data-${i}`);
});

test('locked MOVE retries cannot overwrite the destination after partial source deletion', async () => {
	const lock = { ...LOCK_DETAIL_SAMPLE, root: '/source/' };
	const token = `(<urn:uuid:${lock.token}>)`;
	const source = serializeDirectorySidecar({ kind: 'directory', locks: [lock] });
	const bucket = createTrackingBucket([
		createObject('.meta/source.json', { bodyText: source }),
		...Array.from({ length: 1001 }, (_, i) => createObject(`source/${1000 + i}`, { bodyText: `data-${i}` })),
	]);
	const list = bucket.list;
	bucket.list = async (options) => {
		const page = await list(options);
		if (page.objects.length <= 1000) return page;
		return options.cursor === 'last'
			? { objects: page.objects.slice(1000), truncated: false }
			: { objects: page.objects.slice(0, 1000), truncated: true, cursor: 'last' };
	};
	const remove = bucket.delete;
	bucket.delete = async (keys) => {
		if ([].concat(keys).includes('.meta/source.json')) throw new Error('second delete failed');
		await remove(keys);
	};
	const move = (store, headers) =>
		handleMove(
			new Request('http://example.com/source/', { method: 'MOVE', headers: { Destination: '/dest/', ...headers } }),
			store,
			{ sidecarPrefix: '.meta' },
		);
	await assert.rejects(move(bucket, { If: token }), /second delete failed/);
	const remaining = [...bucket.objects.keys()].filter((key) => key.startsWith('source/'));
	assert.deepEqual(remaining, ['source/2000']);

	// The same lock now exists at both roots. Replaying the original If only authorizes the source.
	const retry = createTrackingBucket([...bucket.objects.values()]);
	const both = `</source/> ${token} </dest/> ${token}`;
	for (const [headers, status] of [
		[{}, 423],
		[{ Overwrite: 'F' }, 423],
		[{ If: token }, 423],
		[{ If: token, Overwrite: 'F' }, 423],
		[{ If: both }, 409],
		[{ If: both, Overwrite: 'F' }, 412],
	]) {
		assert.equal((await move(retry, headers)).status, status, JSON.stringify(headers));
	}
	assert.deepEqual(retry.operations, { put: [], delete: [] });
	assert.equal(retry.objects.get('.meta/source.json')?.bodyText, source);
	assert.equal(retry.objects.get('source/2000')?.bodyText, 'data-1000');
	const dest = parseDirectorySidecar(retry.objects.get('.meta/dest.json')?.bodyText);
	assert.deepEqual(dest?.locks, [{ ...lock, root: '/dest/' }]);
	const pending = JSON.parse(retry.objects.get('.meta/source/.move-pending')?.bodyText);
	assert.deepEqual(pending, { destination: 'dest', count: 1002 });
	for (let i = 0; i < 1001; i++) assert.equal(retry.objects.get(`dest/${1000 + i}`)?.bodyText, `data-${i}`);
});

test('multi-batch MOVE reuses the lock scan and leaves no source or cleanup metadata on success', async () => {
	const bucket = createTrackingBucket([
		createObject('.__sidecar__/source.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
		...Array.from({ length: 1000 }, (_, i) => createObject(`source/${i}`, { bodyText: `data-${i}` })),
	]);
	const prefixes = [];
	const list = bucket.list;
	bucket.list = async (options) => {
		prefixes.push(options.prefix);
		return list(options);
	};
	const response = await handleMove(
		new Request('http://example.com/source/', { method: 'MOVE', headers: { Destination: '/dest/' } }),
		bucket,
	);
	assert.equal(response.status, 201);
	assert.equal(bucket.objects.size, 1001);
	assert.ok(bucket.objects.has('.__sidecar__/dest.json'));
	for (let i = 0; i < 1000; i++) assert.equal(bucket.objects.get(`dest/${i}`)?.bodyText, `data-${i}`);
	for (const prefix of ['source/', '.__sidecar__/source/']) {
		assert.equal(prefixes.filter((value) => value === prefix).length, 1, prefix);
	}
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

test('LOCK grants Infinite as a finite lease and PROPFIND reports the time left', async (t) => {
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	const bucket = createTrackingBucket([createObject('file')]);
	const url = 'http://example.com/file';
	const lock = await handleLock(
		new Request(url, {
			method: 'LOCK',
			headers: { Timeout: 'Infinite' },
			body: '<lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>',
		}),
		bucket,
	);
	assert.equal(lock.status, 201);
	assert.match(await lock.text(), /<timeout>Second-604800<\/timeout>/);
	now += 2500;
	const discovery = await handlePropfind(new Request(url, { method: 'PROPFIND' }), bucket);
	assert.equal(discovery.status, 207);
	assert.match(await discovery.text(), /<timeout>Second-604798<\/timeout>/);
});

test('LOCK refresh reports the actual root for legacy locks without lock_root', async () => {
	for (const directory of [false, true]) {
		const customMetadata = {
			...(directory ? { resourcetype: '<collection />' } : {}),
			lock_token: LOCK_DETAIL_SAMPLE.token,
			lock_scope: 'exclusive',
			lock_depth: directory ? 'infinity' : '0',
			lock_expires_at: String(LOCK_DETAIL_SAMPLE.expiresAt),
		};
		const bucket = createTrackingBucket([
			createObject('a b', { customMetadata }),
			...(directory ? [createObject('a b/child')] : []),
		]);
		const request = new Request(`http://example.com/a%20b${directory ? '/child' : ''}`, {
			method: 'LOCK',
			headers: { If: `(<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>)`, Timeout: 'Second-120' },
		});
		const response = await handleLock(request, bucket);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('Lock-Token'), `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`);
		const xml = await response.text();
		const root = `/a%20b${directory ? '/' : ''}`;
		assert.ok(xml.includes(`<lockroot><href>${root}</href></lockroot>`));
		assert.ok(xml.includes(`<depth>${customMetadata.lock_depth}</depth>`));
		const [stored] = JSON.parse(bucket.objects.get('.__sidecar__/a b.json').bodyText).locks;
		assert.equal(stored.root, root);
		assert.equal(stored.depth, customMetadata.lock_depth);
	}
});

test('LOCK refresh works for sidecar-only directory lock', async () => {
	const first = { ...LOCK_DETAIL_SAMPLE, scope: 'shared' };
	const other = { ...first, token: 'other', depth: '0', owner: 'other owner' };
	const sidecarPayload = serializeDirectorySidecar({ kind: 'directory', locks: [first, other] });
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
	assert.equal((await response.text()).match(/<lockroot><href>\/docs\/<\/href><\/lockroot>/g)?.length, 2);
	const updated = bucket.objects.get('.__sidecar__/docs.json');
	assert.ok(updated);
	const parsed = parseDirectorySidecar(updated.bodyText);
	assert.equal(parsed.locks[0].token, first.token);
	assert.equal(parsed.locks[0].root, '/docs/');
	assert.deepEqual(parsed.locks[1], other);
});

test('LOCK refresh migrates legacy directory lock to sidecar', async () => {
	const legacyMetadata = {
		resourcetype: '<collection />',
		project: 'keep',
		[DEAD_PROPERTY_KEY]: JSON.stringify(DISPLAYNAME_PROPERTY),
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
	assert.deepEqual(parsed.props, SIDE_CAR_PROPS);
	const updatedObject = bucket.objects.get('docs');
	assert.ok(updatedObject);
	assert.deepEqual(updatedObject.customMetadata, { resourcetype: '<collection />', project: 'keep' });
});

test('LOCK refresh through a child migrates legacy metadata at the ancestor, not the request path', async () => {
	const lock = { ...LOCK_DETAIL_SAMPLE, root: '/docs/' };
	const bucket = createTrackingBucket([
		createObject('docs', { customMetadata: { resourcetype: '<collection />', lock_records: JSON.stringify([lock]) } }),
		createObject('docs/file.txt', { bodyText: 'unchanged' }),
	]);
	const response = await dispatchHandler(
		new Request('http://example.com/docs/file.txt', {
			method: 'LOCK',
			headers: { If: `(<urn:uuid:${lock.token}>)`, Timeout: 'Second-120' },
		}),
		bucket,
	);
	assert.equal(response.status, 200);
	assert.equal(bucket.objects.has('.__sidecar__/docs/file.txt.json'), false);
	const parent = parseDirectorySidecar(bucket.objects.get('.__sidecar__/docs.json')?.bodyText);
	assert.equal(parent?.locks?.[0].timeout, 'Second-120');
	assert.equal(bucket.objects.get('docs/file.txt').bodyText, 'unchanged');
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
			Depth: '0',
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
	assert.equal(refreshedLock.depth, 'infinity');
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
	assert.deepStrictEqual(bucket.operations.delete, ['file.txt']);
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
	assert.deepStrictEqual(bucket.operations.delete, ['docs/file.txt']);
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
	assert.deepStrictEqual(bucket.operations.delete, ['file.txt']);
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

test('file LOCK cannot replace a same-name directory or its lock', async () => {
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

	assert.equal(response.status, 409);
	assert.equal(response.headers.get('Lock-Token'), null);
	assert.equal(bucket.objects.get('.__sidecar__/file.txt.json').bodyText, sidecarPayload);
	assert.equal(bucket.objects.get('file.txt').customMetadata.lock_records, undefined);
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

test('UNLOCK of a legacy file lock cannot repurpose a same-name directory sidecar', async () => {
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

	assert.equal(response.status, 409);
	assert.equal(bucket.objects.get('file.txt').customMetadata.lock_records, JSON.stringify([fileLock]));
	assert.equal(bucket.objects.get('.__sidecar__/file.txt.json').bodyText, sidecarPayload);
	const deleteResponse = await handleDelete(new Request('http://example.com/file.txt', { method: 'DELETE' }), bucket);
	assert.equal(deleteResponse.status, 423);
});

for (const [method, depth, status] of [
	['PROPFIND', 'infinity', 207],
	['COPY', '0', 201],
	['COPY', 'infinity', 201],
	['MOVE', 'infinity', 201],
	['DELETE', 'infinity', 204],
]) {
	test(`${method} Depth ${depth} reads only the required sidecars under a custom prefix`, async () => {
		const config = resolveSidecarConfig({ SIDECAR_PREFIX: '.meta' });
		const bucket = createTrackingBucket(
			['a', 'a/k', 'ab', 'a.json'].map((path) =>
				createObject(getDirectorySidecarKey(path, config), {
					bodyText: serializeDirectorySidecar({ kind: 'directory', props: SIDE_CAR_PROPS }),
				}),
			),
		);
		const list = bucket.list;
		const prefixes = [];
		bucket.list = async (options) => {
			prefixes.push(options.prefix);
			return list(options);
		};
		const headers = { Depth: depth };
		if (method === 'COPY' || method === 'MOVE') headers.Destination = 'http://example.com/z/';
		const response = await dispatchHandler(new Request('http://example.com/a/', { method, headers }), bucket, config);
		assert.equal(response.status, status);
		assert.ok(!prefixes.includes('.meta/a'));
		assert.equal(prefixes.includes('.meta/a/'), depth !== '0');
		assert.ok(bucket.objects.has('.meta/ab.json'));
		assert.ok(bucket.objects.has('.meta/a.json.json'));
		const keepSource = method === 'COPY' || method === 'PROPFIND';
		assert.equal(bucket.objects.has('.meta/a.json'), keepSource);
		assert.equal(bucket.objects.has('.meta/a/k.json'), keepSource);
		if (headers.Destination) {
			assert.deepEqual(parseDirectorySidecar(bucket.objects.get('.meta/z.json').bodyText).props, SIDE_CAR_PROPS);
			assert.equal(bucket.objects.has('.meta/z/k.json'), depth !== '0');
		} else if (method === 'PROPFIND') {
			assert.match(await response.text(), /<href>\/a\/k\/<\/href>/);
		}
	});
}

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

test('COPY Depth 0 from an implicit source preserves an existing collection and all its contents', async () => {
	const bucket = createTrackingBucket([
		createObject('source/readme.txt', { bodyText: 'new' }),
		createObject('dest/keep.txt', { bodyText: 'original' }),
		createObject('.__sidecar__/dest.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
	]);
	const response = await handleCopy(
		new Request('http://example.com/source/', { method: 'COPY', headers: { Destination: '/dest/', Depth: '0' } }),
		bucket,
	);
	assert.equal(response.status, 404);
	assert.deepEqual(bucket.operations, { put: [], delete: [] });
	assert.equal(bucket.objects.get('dest/keep.txt')?.bodyText, 'original');
});

for (const [method, handler] of [
	['COPY', handleCopy],
	['MOVE', handleMove],
]) {
	test(`${method} rejects ambiguous trailing slash keys before overwrite`, async () => {
		const bucket = createTrackingBucket(['src/foo', 'src/foo/', 'dest/keep'].map((key) => createObject(key)));
		const response = await handler(
			new Request('http://example.com/src/', { method, headers: { Destination: '/dest/' } }),
			bucket,
		);
		assert.equal(response.status, 409);
		assert.deepEqual(bucket.operations, { put: [], delete: [] });
	});

	test(`${method} cannot overwrite a file through a collection Destination URI`, async () => {
		for (const source of ['src', 'src/']) {
			const bucket = createTrackingBucket([
				createObject(source === 'src' ? 'src' : 'src/child'),
				createObject('dest', { bodyText: 'keep' }),
			]);
			const response = await handler(
				new Request(`http://example.com/${source}`, { method, headers: { Destination: '/dest/?q=1' } }),
				bucket,
			);
			assert.equal(response.status, 409);
			assert.deepEqual(bucket.operations, { put: [], delete: [] });
		}
	});
}

test('file MOVE records cleanup intent before replacing a legacy collection and removes it on success', async () => {
	const bucket = createTrackingBucket([
		createObject('src', { bodyText: 'new' }),
		createObject('dest', { customMetadata: { resourcetype: '<collection />' } }),
		createObject('dest/child', { bodyText: 'old' }),
		createObject('.__sidecar__/dest.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
	]);
	const move = () =>
		handleMove(new Request('http://example.com/src', { method: 'MOVE', headers: { Destination: '/dest' } }), bucket);
	const put = bucket.put;
	bucket.put = async () => {
		throw new Error('PUT failed');
	};
	await assert.rejects(move(), /PUT failed/);
	assert.deepEqual(bucket.operations.delete, []);
	bucket.put = put;
	assert.equal((await move()).status, 204);
	assert.deepEqual([...bucket.objects.keys()], ['dest']);
	assert.equal(bucket.objects.get('dest').bodyText, 'new');
});

test('file MOVE with lost target PUT confirmation cannot forget cleanup on retry', async () => {
	const bucket = createTrackingBucket([
		createObject('src', { bodyText: 'new' }),
		createObject('dest', { customMetadata: { resourcetype: '<collection />' } }),
		createObject('dest/child', { bodyText: 'old' }),
	]);
	const config = { sidecarPrefix: '.private/meta' };
	const move = (store) =>
		handleMove(
			new Request('http://example.com/src', {
				method: 'MOVE',
				headers: { Destination: '/dest' },
			}),
			store,
			config,
		);
	const put = bucket.put;
	bucket.put = async (key, ...args) => {
		const result = await put(key, ...args);
		if (key === 'dest') throw new Error('lost acknowledgement');
		return result;
	};
	await assert.rejects(move(bucket), /lost acknowledgement/);
	assert.deepEqual(bucket.operations.delete, []);
	const retry = createTrackingBucket([...bucket.objects.values()]);
	assert.equal((await move(retry)).status, 409);
	assert.deepEqual(retry.operations, { put: [], delete: [] });
	assert.equal(retry.objects.get('src')?.bodyText, 'new');
	assert.equal(retry.objects.get('dest')?.bodyText, 'new');
	assert.equal(retry.objects.get('dest/child')?.bodyText, 'old');
});

test('file MOVE keeps the source if cleanup of the replaced collection fails', async () => {
	const bucket = createTrackingBucket([
		createObject('src', { bodyText: 'new' }),
		createObject('dest', { customMetadata: { resourcetype: '<collection />' } }),
		createObject('dest/child', { bodyText: 'old' }),
	]);
	const remove = bucket.delete;
	bucket.delete = async (keys) => {
		if ([].concat(keys).includes('dest/child')) throw new Error('cleanup failed');
		await remove(keys);
	};
	await assert.rejects(
		handleMove(new Request('http://example.com/src', { method: 'MOVE', headers: { Destination: '/dest' } }), bucket),
		/cleanup failed/,
	);
	assert.equal(bucket.objects.get('src')?.bodyText, 'new');
	assert.equal(bucket.objects.get('dest')?.bodyText, 'new');
	assert.equal(bucket.objects.get('dest/child')?.bodyText, 'old');
	const retry = createTrackingBucket([...bucket.objects.values()]);
	const move = (headers = {}) =>
		handleMove(
			new Request('http://example.com/src', {
				method: 'MOVE',
				headers: { Destination: '/dest', ...headers },
			}),
			retry,
		);
	assert.equal((await move({ Overwrite: 'F' })).status, 412);
	assert.equal((await move()).status, 409);
	assert.deepEqual(retry.operations, { put: [], delete: [] });
	assert.equal(retry.objects.get('src')?.bodyText, 'new');
	assert.equal(retry.objects.get('dest')?.bodyText, 'new');
	assert.equal(retry.objects.get('dest/child')?.bodyText, 'old');
});

test('file MOVE keeps old target on failed PUT', async () => {
	const bucket = createTrackingBucket(['src', 'dest'].map((key) => createObject(key, { bodyText: key })));
	bucket.put = async () => {
		throw new Error('write failed');
	};
	await assert.rejects(
		handleMove(new Request('http://example.com/src', { method: 'MOVE', headers: { Destination: '/dest' } }), bucket),
		/write failed/,
	);
	assert.equal(bucket.objects.get('dest')?.bodyText, 'dest');
	assert.equal(bucket.objects.get('src')?.bodyText, 'src');
});

for (const [method, handler] of [
	['COPY', handleCopy],
	['MOVE', handleMove],
]) {
	test(`${method} collection preserves legacy file properties under a same-name directory sidecar`, async () => {
		const props = JSON.stringify(CUSTOM_DEAD_PROPERTY);
		const bucket = createTrackingBucket([
			createObject('src/item', { bodyText: 'file', customMetadata: { [CUSTOM_DEAD_PROPERTY_KEY]: props } }),
			createObject('.__sidecar__/src/item.json', {
				bodyText: serializeDirectorySidecar({ kind: 'directory', props: SIDE_CAR_PROPS }),
			}),
		]);
		const response = await handler(
			new Request('http://example.com/src/', { method, headers: { Destination: '/dest/' } }),
			bucket,
		);
		assert.equal(response.status, 201);
		assert.equal(bucket.objects.get('dest/item').customMetadata[CUSTOM_DEAD_PROPERTY_KEY], props);
		assert.deepEqual(
			parseDirectorySidecar(bucket.objects.get('.__sidecar__/dest/item.json').bodyText).props,
			SIDE_CAR_PROPS,
		);
	});
}

for (const [method, handler] of [
	['COPY', handleCopy],
	['MOVE', handleMove],
]) {
	test(`${method} preserves the old collection when the first file PUT fails`, async () => {
		const bucket = createTrackingBucket([
			createObject('src/item', { bodyText: 'new' }),
			createObject('dest/item', { bodyText: 'old' }),
			createObject('dest/other', { bodyText: 'keep' }),
			createObject('.__sidecar__/dest.json', {
				bodyText: serializeDirectorySidecar({ kind: 'directory', props: SIDE_CAR_PROPS }),
			}),
		]);
		bucket.put = async () => {
			throw new Error('write failed');
		};
		await assert.rejects(
			handler(new Request('http://example.com/src/', { method, headers: { Destination: '/dest/' } }), bucket),
			/write failed/,
		);
		assert.deepEqual(bucket.operations.delete, []);
		assert.equal(bucket.objects.get('src/item')?.bodyText, 'new');
		assert.equal(bucket.objects.get('dest/item')?.bodyText, 'old');
		assert.equal(bucket.objects.get('dest/other')?.bodyText, 'keep');
	});
}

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

for (const [method, handler] of [
	['COPY', handleCopy],
	['MOVE', handleMove],
]) {
	const source = createObject('source.txt', { bodyText: 'new' });
	const child = createObject('dest/readme.txt', { bodyText: 'existing' });
	const sidecar = createObject('.__sidecar__/dest.json', {
		bodyText: serializeDirectorySidecar({ kind: 'directory', props: SIDE_CAR_PROPS }),
	});
	const marker = createObject('dest', { customMetadata: { resourcetype: '<collection />' } });
	const send = (bucket, destination, headers) =>
		handler(
			new Request('http://example.com/source.txt', { method, headers: { Destination: destination, ...headers } }),
			bucket,
		);

	test(`file ${method} replaces only a pristine empty MKCOL after writing the target`, async () => {
		for (const headers of [{ Overwrite: 'T' }, {}]) {
			const bucket = createTrackingBucket([source]);
			const mkcol = new Request('http://example.com/dest/', { method: 'MKCOL' });
			assert.equal((await handleMkcol(mkcol, bucket)).status, 201);
			bucket.operations.put.length = 0;
			assert.equal((await send(bucket, '/dest/', { Overwrite: 'F' })).status, 412);
			assert.deepEqual(bucket.operations, { put: [], delete: [] });
			const remove = bucket.delete;
			bucket.delete = async (keys) => {
				assert.equal(bucket.objects.get('dest')?.bodyText, 'new');
				if ([keys].flat().includes(sidecar.key)) assert.ok(bucket.objects.has(source.key));
				if ([keys].flat().includes(source.key)) assert.ok(!bucket.objects.has(sidecar.key));
				await remove(keys);
			};
			const response = await send(bucket, '/dest/', headers);
			assert.equal(response.status, 204);
			assert.equal(response.headers.has('Location'), false);
			assert.equal(bucket.objects.get('dest').bodyText, 'new');
			assert.equal(bucket.objects.has(source.key), method === 'COPY');
			assert.equal(bucket.objects.has(sidecar.key), false);
			assert.equal(bucket.objects.has('.__sidecar__/source.txt/.move-pending'), false);
			if (method === 'COPY')
				assert.deepEqual(
					bucket.operations.put.map(({ key }) => key),
					['dest'],
				);
		}
	});

	test(`file ${method} does not discard extra or inconsistent MKCOL data or hidden descendants`, async () => {
		const body = serializeDirectorySidecar({ kind: 'directory', uploaded: source.uploaded });
		const directory = (bodyText, inline = bodyText, custom = {}, httpMetadata = {}) =>
			createObject(sidecar.key, {
				bodyText,
				customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: inline, ...custom },
				httpMetadata,
			});
		for (const entries of [
			[createObject(sidecar.key, { bodyText: body })],
			[directory(body.replace('2024', '2023'), body)],
			[directory(body.replace('.000Z', 'Z'))],
			[directory(body.replace('}', ',"unknown":1}'))],
			[directory(body.replace('}', ',"locks":[]}'))],
			[directory(body, body, { extra: 'keep' })],
			[directory(body, body, {}, { contentLanguage: 'zh' })],
			[directory(body), child],
			[directory(body), createObject('.__sidecar__/dest/sub.json', { bodyText: body })],
			[directory(body), createObject('.__sidecar__/dest/.move-pending')],
			[directory(body), createObject('.__sidecar__/dest/.file-removed')],
		]) {
			const bucket = createTrackingBucket([source, ...entries]);
			assert.equal((await send(bucket, '/dest/', { Overwrite: 'T' })).status, 409, JSON.stringify(entries));
			assert.deepEqual(bucket.operations, { put: [], delete: [] });
		}
	});

	test(`file ${method} retains the source when empty MKCOL cleanup fails`, async () => {
		const bucket = createTrackingBucket([source]);
		await handleMkcol(new Request('http://example.com/dest/', { method: 'MKCOL' }), bucket);
		bucket.delete = async (keys) => {
			assert.deepEqual([keys].flat(), [sidecar.key]);
			throw new Error('sidecar cleanup failed');
		};
		await assert.rejects(send(bucket, '/dest/', {}), /sidecar cleanup failed/);
		assert.equal(bucket.objects.get('dest')?.bodyText, 'new');
		assert.ok(bucket.objects.has(sidecar.key));
		assert.ok(bucket.objects.has(source.key));
		assert.equal(bucket.objects.has('.__sidecar__/source.txt/.move-pending'), method === 'MOVE');
		if (method === 'MOVE') {
			const retry = createTrackingBucket([...bucket.objects.values()]);
			assert.equal((await send(retry, '/dest', {})).status, 409);
			assert.deepEqual(retry.operations, { put: [], delete: [] });
		}
	});

	for (const [headers, status] of [
		[{ Overwrite: 'F' }, 412],
		[{ Overwrite: 'T' }, 409],
		[{}, 409],
	]) {
		test(`file ${method} preserves an existing collection URI with Overwrite ${headers.Overwrite ?? 'omitted'}`, async () => {
			for (const existing of [[child], [sidecar], [sidecar, child], [marker, child]]) {
				const bucket = createTrackingBucket([source, ...existing]);
				const response = await send(bucket, 'http://example.com/dest/?q=1', headers);
				assert.equal(response.status, status, existing[0].key);
				assert.deepEqual(bucket.operations, { put: [], delete: [] });
				assert.deepEqual([...bucket.objects.values()], [source, ...existing]);
			}
		});
	}

	test(`file ${method} without a trailing slash can still shadow a virtual directory`, async () => {
		for (const existing of [[child], [sidecar], [sidecar, child]]) {
			for (const overwrite of ['F', 'T']) {
				const bucket = createTrackingBucket([source, ...existing]);
				const response = await send(bucket, '/dest', { Overwrite: overwrite });
				assert.equal(response.status, 201);
				assert.equal(response.headers.get('Location'), '/dest');
				assert.equal(bucket.objects.get('dest').bodyText, 'new');
				assert.equal(bucket.objects.has('source.txt'), method === 'COPY');
				for (const object of existing) assert.deepEqual(bucket.objects.get(object.key), object);
			}
		}
	});
}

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
		uploaded: bucket.objects.get('docs').uploaded,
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
		uploaded: new Date('2024-01-01T00:00:00.000Z'),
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

for (const [method, handler, body] of [
	['DELETE', handleDelete],
	['MOVE', handleMove],
	['COPY', handleCopy],
	[
		'PROPPATCH',
		handleProppatch,
		'<propertyupdate xmlns="DAV:"><set><prop><displayname>X</displayname></prop></set></propertyupdate>',
	],
	[
		'LOCK',
		handleLock,
		'<lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>',
	],
	['UNLOCK', handleUnlock],
]) {
	test(`${method} with a trailing slash does not mutate a file`, async () => {
		const headers = { Destination: '/out' };
		const objects = [createObject('item', { bodyText: 'unique' })];
		if (method === 'UNLOCK') {
			headers['Lock-Token'] = `<urn:uuid:${LOCK_DETAIL_SAMPLE.token}>`;
			objects.push(
				createObject('.__sidecar__/item.json', {
					bodyText: serializeResourceSidecar({ kind: 'file', locks: [LOCK_DETAIL_SAMPLE] }),
				}),
			);
		}
		const bucket = createTrackingBucket(objects);
		const request = new Request('http://example.com/item/', { method, headers, body });
		assert.equal((await handler(request, bucket)).status, 404);
		for (const object of objects) assert.deepEqual(bucket.objects.get(object.key), object);
		assert.equal(bucket.objects.has('out'), false);
		assert.equal(bucket.objects.has('.__sidecar__/item.json'), method === 'UNLOCK');
	});
}

for (const [method, handler] of [
	['DELETE', handleDelete],
	['MOVE', handleMove],
]) {
	test(`replaying file ${method} cannot expand to a newly revealed collection`, async () => {
		for (const kind of ['empty', 'implicit', 'nonempty']) {
			const directory = serializeDirectorySidecar({ kind: 'directory', props: SIDE_CAR_PROPS });
			const bucket = createTrackingBucket([
				createObject('item', { bodyText: 'unique' }),
				...(kind === 'implicit' ? [] : [createObject('.meta/item.json', { bodyText: directory })]),
				...(kind === 'empty' ? [] : [createObject('item/child', { bodyText: 'keep' })]),
			]);
			const run = (store, path, destination = '/out') =>
				handler(
					new Request(`http://example.com/${path}`, {
						method,
						headers: method === 'MOVE' ? { Destination: destination } : {},
					}),
					store,
					{ sidecarPrefix: '.meta' },
				);
			assert.equal((await run(bucket, 'item')).status, method === 'MOVE' ? 201 : 204);
			const retry = createTrackingBucket([...bucket.objects.values()]);
			assert.equal((await run(retry, 'item')).status, 409, kind);
			assert.deepEqual(retry.operations, { put: [], delete: [] });
			if (method === 'MOVE') assert.equal(retry.objects.get('out')?.bodyText, 'unique');
			if (kind !== 'implicit') assert.equal(retry.objects.get('.meta/item.json')?.bodyText, directory);
			if (kind !== 'empty') assert.equal(retry.objects.get('item/child')?.bodyText, 'keep');
			assert.equal((await run(retry, 'item/', '/folder/')).status, method === 'MOVE' ? 201 : 204);
			const expected = method === 'MOVE' ? ['out'] : [];
			if (method === 'MOVE' && kind !== 'implicit') expected.push('.meta/folder.json');
			if (method === 'MOVE' && kind !== 'empty') expected.push('folder/child');
			assert.deepEqual([...retry.objects.keys()].sort(), expected.sort());
		}
	});

	test(`${method} of a file reveals the same-name directory with its original metadata`, async () => {
		const bodyText = serializeDirectorySidecar({ kind: 'directory', props: SIDE_CAR_PROPS });
		const bucket = createTrackingBucket([
			createObject('item', { bodyText: 'file' }),
			createObject('.__sidecar__/item.json', { bodyText }),
		]);
		const response = await handler(
			new Request('http://example.com/item', { method, headers: method === 'MOVE' ? { Destination: '/new' } : {} }),
			bucket,
		);
		assert.equal(response.status, method === 'MOVE' ? 201 : 204);
		assert.equal(bucket.objects.has('item'), false);
		assert.equal(bucket.objects.get('.__sidecar__/item.json')?.bodyText, bodyText);
		assert.equal(
			(
				await handlePropfind(
					new Request('http://example.com/item/', { method: 'PROPFIND', headers: { Depth: '0' } }),
					bucket,
				)
			).status,
			207,
		);
	});
}

for (const [method, handler] of [
	['COPY', handleCopy],
	['MOVE', handleMove],
]) {
	test(`file ${method} refuses to replace a directory sidecar with file metadata`, async () => {
		const bucket = createTrackingBucket([
			createObject('src', { bodyText: 'content' }),
			createObject('.__sidecar__/src.json', {
				bodyText: serializeResourceSidecar({ kind: 'file', props: SIDE_CAR_PROPS }),
			}),
			createObject('.__sidecar__/dest.json', { bodyText: serializeDirectorySidecar({ kind: 'directory' }) }),
		]);
		const response = await handler(
			new Request('http://example.com/src', { method, headers: { Destination: '/dest' } }),
			bucket,
		);
		assert.equal(response.status, 409);
		assert.deepEqual(bucket.operations, { put: [], delete: [] });
	});
}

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
		createObject('.__sidecar__/nested/orphan.json', inlineSidecar({ kind: 'directory' })),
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
		'/nested/',
		'/nested/orphan/',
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
	assert.equal(body.includes('/orphan.txt'), false);
});

for (const depth of ['1', 'infinity']) {
	test(`PROPFIND Depth ${depth} bounds legacy reads and merges mixed sidecars in listing order`, async () => {
		const directory = '{"kind":"directory"}';
		const names = Array.from({ length: 17 }, (_, index) => `dir-${String(index).padStart(2, '0')}`);
		const objects = names.map((name, index) =>
			createObject(getDirectorySidecarKey(name), {
				bodyText: directory,
				customMetadata: index === 2 ? { [SIDECAR_INLINE_METADATA_KEY]: directory } : {},
			}),
		);
		objects.splice(1, 0, createObject(getDirectorySidecarKey('dir-00/child'), { bodyText: directory }));
		objects.push(
			createObject(getDirectorySidecarKey('orphan'), { bodyText: '{"kind":"file"}' }),
			createObject(getDirectorySidecarKey('orphan/empty'), { bodyText: directory }),
		);
		const bucket = createListingBucket(objects);
		const get = bucket.get;
		let active = 0;
		let peak = 0;
		const reads = [];
		bucket.get = async (key) => {
			reads.push(key);
			peak = Math.max(peak, ++active);
			if (reads.length % 2) await new Promise((resolve) => setImmediate(resolve));
			active--;
			return get(key);
		};
		const response = await handlePropfind(
			new Request('http://example.com/', { method: 'PROPFIND', headers: { Depth: depth } }),
			bucket,
		);
		assert.equal(response.status, 207);
		assert.ok(peak > 1 && peak <= 6, `peak: ${peak}`);
		if (depth === 'infinity') names.splice(1, 0, 'dir-00/child');
		names.push('orphan');
		if (depth === 'infinity') names.push('orphan/empty');
		assert.deepEqual(
			Array.from((await response.text()).matchAll(/<href>\/(.*?)<\/href>/g), (match) => match[1]),
			['', ...names.map((name) => `${name}/`)],
		);
		assert.deepEqual(
			reads,
			[...names.filter((name) => name !== 'dir-02'), ...(depth === '1' ? ['orphan/empty'] : [])].map((name) =>
				getDirectorySidecarKey(name),
			),
		);
	});

	test(`PROPFIND Depth ${depth} drains outstanding reads and stops on a legacy sidecar error`, async () => {
		const bucket = createListingBucket(
			Array.from({ length: 20 }, (_, index) => createObject(getDirectorySidecarKey(`dir-${index}`))),
		);
		let started = 0;
		let completed = 0;
		bucket.get = async () => {
			if (++started === 2) throw new Error('legacy body unavailable');
			await new Promise((resolve) => setImmediate(resolve));
			completed++;
			return null;
		};
		await assert.rejects(
			handlePropfind(new Request('http://example.com/', { method: 'PROPFIND', headers: { Depth: depth } }), bucket),
			/legacy body unavailable/,
		);
		assert.ok(started <= 6, `started: ${started}`);
		assert.equal(completed, started - 1);
	});

	for (const sidecars of [false, true]) {
		test(`PROPFIND Depth ${depth} stops at the last ${sidecars ? 'sidecar' : 'object'} page`, async () => {
			const bucket = createListingBucket(
				['first', 'last'].map((name) =>
					sidecars
						? createObject(getDirectorySidecarKey(name), { bodyText: '{"kind":"directory"}' })
						: createObject(name),
				),
			);
			const list = bucket.list;
			const cursors = [];
			bucket.list = async (options) => {
				if (options.prefix !== (sidecars ? `${DEFAULT_SIDECAR_PREFIX}/` : '')) return list(options);
				cursors.push(options.cursor);
				assert.ok(cursors.length <= 2, 'repeated the final page');
				const { objects } = await list(options);
				return options.cursor === undefined
					? { objects: objects.slice(0, 1), truncated: true, cursor: 'next' }
					: { objects: objects.slice(1), truncated: false };
			};
			const response = await handlePropfind(
				new Request('http://example.com/', { method: 'PROPFIND', headers: { Depth: depth } }),
				bucket,
			);
			assert.equal(response.status, 207);
			assert.deepEqual(cursors, [undefined, 'next']);
			const xml = await response.text();
			assert.equal(xml.match(/<response>/g).length, 3);
			assert.match(xml, /<href>\/first\/?<\/href>/);
			assert.match(xml, /<href>\/last\/?<\/href>/);
		});
	}
}

test('PROPFIND uses small initial buffers for Depth 0 and short listings', async () => {
	const bucket = createListingBucket([createObject('a'), createObject('b')]);
	for (const [path, depth] of [
		['a', '0'],
		['', '1'],
	]) {
		const response = await handlePropfind(
			new Request(`http://example.com/${path}`, { method: 'PROPFIND', headers: { Depth: depth } }),
			bucket,
		);
		const reader = response.body.getReader();
		const { value } = await reader.read();
		assert.ok(value.buffer.byteLength <= 4096, `allocated ${value.buffer.byteLength} bytes`);
		assert.match(new TextDecoder().decode(value), /<\/multistatus>\s*$/);
		assert.equal((await reader.read()).done, true);
	}
});

test('PROPFIND streams large allprop values on demand and stops rendering when cancelled', async () => {
	const valueXml = '目录𠮷'.repeat(7000);
	const bodyText = serializeResourceSidecar({
		kind: 'file',
		props: { [CUSTOM_DEAD_PROPERTY_KEY]: { ...CUSTOM_DEAD_PROPERTY, valueXml } },
	});
	let rendered = 0;
	const files = ['a', 'b', 'c'].map((key) => {
		const object = createObject(key);
		object.uploaded.toISOString = () => {
			rendered++;
			return '2024-01-01T00:00:00.000Z';
		};
		return object;
	});
	const bucket = createListingBucket([
		...files,
		...files.map(({ key }) => createObject(getDirectorySidecarKey(key), { bodyText })),
		createObject('d', { customMetadata: { [CUSTOM_DEAD_PROPERTY_KEY]: '{broken', lock_records: '[broken' } }),
	]);
	async function open(depth) {
		const response = await handlePropfind(
			new Request('http://example.com/', { method: 'PROPFIND', headers: { Depth: depth } }),
			bucket,
		);
		assert.equal(response.status, 207);
		assert.equal(response.headers.get('Content-Type'), 'application/xml; charset=utf-8');
		assert.equal(rendered, 0);
		return response.body.getReader();
	}
	const reader = await open('1');
	assert.ok((await reader.read()).value.byteLength <= 32768);
	await reader.cancel();
	assert.equal((await reader.read()).done, true);
	assert.ok(rendered < files.length);

	rendered = 0;
	const full = await open('infinity');
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let xml = '';
	for (;;) {
		const { done, value } = await full.read();
		if (done) break;
		assert.ok(value.byteLength > 0 && value.byteLength <= 32768);
		xml += decoder.decode(value, { stream: true });
	}
	xml += decoder.decode();
	assert.equal(rendered, files.length);
	assert.equal(xml.split(valueXml).length, files.length + 1);
	assert.match(xml, /^<\?xml .*<multistatus xmlns="DAV:">.*<\/multistatus>\s*$/s);
	assert.doesNotMatch(xml, /broken/);
	assert.deepEqual(
		Array.from(xml.matchAll(/<href>\/(.*?)<\/href>/g), (m) => m[1]),
		['', 'a', 'b', 'c', 'd'],
	);
});

for (const depth of ['1', 'infinity']) {
	for (const sidecars of [false, true]) {
		test(`PROPFIND Depth ${depth} aborts on the 5001st visible ${sidecars ? 'sidecar' : 'object'} without rendering`, async () => {
			const bucket = createListingBucket([]);
			const prefix = sidecars ? `${DEFAULT_SIDECAR_PREFIX}/` : '';
			const payload = serializeDirectorySidecar({ kind: 'directory' });
			let pages = 0;
			let rendered = 0;
			bucket.list = async (options) => {
				if (sidecars && options.prefix === '') return { objects: [], truncated: false };
				assert.equal(options.prefix, prefix);
				assert.ok(++pages <= 6, 'fetched another page after reaching the cap');
				const objects = Array.from({ length: pages === 6 ? 1 : 1000 }, (_, i) => {
					const name = `${pages}-${i}`;
					const object = sidecars
						? createObject(getDirectorySidecarKey(name), { customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: payload } })
						: createObject(name);
					object.uploaded.toISOString = () => {
						rendered++;
						return '2024-01-01T00:00:00.000Z';
					};
					return object;
				});
				return { objects, truncated: true, cursor: String(pages) };
			};
			const response = await handlePropfind(
				new Request('http://example.com/', { method: 'PROPFIND', headers: { Depth: depth } }),
				bucket,
			);
			assert.equal(response.status, 507);
			assert.equal(pages, 6);
			assert.equal(rendered, 0);
		});
	}
}

test('shallow GET and PROPFIND hide only strict ancestors backed solely by the internal tree', async () => {
	const sidecarPrefix = '.private/nested/meta';
	const internal = createObject(`${sidecarPrefix}/a.json`, { bodyText: '{"kind":"file"}' });
	for (const [extra, expected] of [
		[[], false],
		[[createObject('.private/nested/public/file')], true],
		[[createObject(`${sidecarPrefix}/.private/nested.json`, { bodyText: '{"kind":"directory"}' })], true],
	]) {
		const bucket = createListingBucket([createObject('.private/user'), internal, ...extra]);
		for (const method of ['GET', 'PROPFIND']) {
			const req = new Request('http://example.com/.private/', { method, headers: { Depth: '1' } });
			const handler = method === 'GET' ? handleGet : handlePropfind;
			const res = await handler(req, bucket, { sidecarPrefix });
			assert.equal(res.status, method === 'GET' ? 200 : 207);
			const text = await res.text();
			assert.ok(text.includes('/.private/user'));
			assert.equal(text.includes('/.private/nested/'), expected, method);
		}
	}
});

test('an ancestor probe skips the internal subtree but follows pagination to a real sibling', async () => {
	const bucket = createListingBucket([
		createObject('.private/meta/file.json', { bodyText: '{"kind":"file"}' }),
		createObject('other/file'),
	]);
	const list = bucket.list;
	const prefixes = [];
	bucket.list = async (options) => {
		prefixes.push(options.prefix);
		if (options.prefix !== '.private/') return list(options);
		assert.equal(options.delimiter, '/');
		return options.cursor === 'next'
			? { objects: [createObject('.private/visible')], truncated: false }
			: { objects: [], delimitedPrefixes: ['.private/meta/'], truncated: true, cursor: 'next' };
	};
	const res = await handleGet(new Request('http://example.com/'), bucket, { sidecarPrefix: '.private/meta' });
	assert.match(await res.text(), /\/\.private\//);
	assert.deepEqual(prefixes, ['', '.private/', '.private/', '.private/meta/']);
});

test('a multi-segment sidecar prefix does not use up a visible slot at the PROPFIND cap', async () => {
	const sidecarPrefix = '.private/meta';
	const objects = Array.from({ length: 5000 }, (_, i) => createObject(`file-${i}`));
	objects.push(
		createObject('.private/meta/file-0.json', { customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: '{"kind":"file"}' } }),
	);
	const list = () =>
		handlePropfind(
			new Request('http://example.com/', {
				method: 'PROPFIND',
				headers: { Depth: '1' },
				body: '<propfind xmlns="DAV:"><prop><getetag/></prop></propfind>',
			}),
			createListingBucket(objects),
			{ sidecarPrefix },
		);
	const res = await list();
	assert.equal(res.status, 207);
	const xml = await res.text();
	assert.equal(xml.match(/<response>/g).length, 5001);
	assert.ok(!xml.includes('/.private/'));
	objects.push(createObject('.private/visible'));
	assert.equal((await list()).status, 507);
});

test('PROPFIND Depth 1 counts unique visible resources, not raw objects, prefixes or file sidecars', async () => {
	const objects = Array.from({ length: 5000 }, (_, i) => createObject(`file-${i}`));
	objects.push(
		createObject('file-0/shadowed'),
		createObject('.__sidecar__/missing.json', { bodyText: '{"kind":"file"}' }),
	);
	const response = await handlePropfind(
		new Request('http://example.com/', {
			method: 'PROPFIND',
			headers: { Depth: '1' },
			body: '<propfind xmlns="DAV:"><prop><getetag/></prop></propfind>',
		}),
		createListingBucket(objects),
	);
	assert.equal(response.status, 207);
	assert.equal((await response.text()).match(/<response>/g).length, 5001);
});

for (const depth of ['1', 'infinity']) {
	test(`PROPFIND Depth ${depth} counts inferred ancestors and stops before the page after entry 5001`, async () => {
		const objects = Array.from({ length: depth === '1' ? 4999 : 4997 }, (_, i) => createObject(`file-${i}`));
		const leaf = createObject(getDirectorySidecarKey('p/deep/empty'), { bodyText: '{"kind":"directory"}' });
		objects.push(leaf);
		for (const overflow of [false, true]) {
			if (overflow) objects.push(createObject('extra'));
			const bucket = createListingBucket(objects);
			const list = bucket.list;
			bucket.list = async (options) => {
				if (!overflow || !options.prefix || options.delimiter) return list(options);
				assert.equal(options.cursor, undefined, 'fetched past the visible entry cap');
				return { objects: [leaf], truncated: true, cursor: 'past-limit' };
			};
			const response = await handlePropfind(
				new Request('http://example.com/', {
					method: 'PROPFIND',
					headers: { Depth: depth },
					body: '<propfind xmlns="DAV:"><prop><getetag/></prop></propfind>',
				}),
				bucket,
			);
			assert.equal(response.status, overflow ? 507 : 207);
			if (!overflow) assert.equal((await response.text()).match(/<response>/g).length, 5001);
		}
	});
}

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
