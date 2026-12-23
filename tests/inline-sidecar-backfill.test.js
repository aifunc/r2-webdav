import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { SIDECAR_INLINE_METADATA_KEY as SOURCE_INLINE_METADATA_KEY } from '../src/domain/directories.js';

const {
	SIDECAR_INLINE_METADATA_KEY,
	SIDECAR_INLINE_METADATA_MAX_BYTES,
	backfillInlineSidecars,
	formatBackfillLogLine,
	getInlineMetadataBackfill,
	resolveSidecarPrefix,
} = await import(pathToFileURL(path.resolve('scripts/backfill-inline-sidecar-metadata.mjs')).href);

function addSidecar(objects, key, body, customMetadata = {}, etag = `etag-${key}`) {
	objects.set(key, {
		key,
		body,
		etag,
		uploaded: new Date('2024-01-01T00:00:00.000Z'),
		customMetadata,
		httpMetadata: { contentType: 'application/json' },
	});
	return objects.get(key);
}

function createBackfillBucket(objects, options = {}) {
	const operations = { list: 0, get: [], put: [] };
	let etagCounter = 0;

	return {
		objects,
		operations,
		async list({ prefix = '', cursor, include } = {}) {
			operations.list += 1;
			const all = [...objects.values()].filter((object) => object.key.startsWith(prefix));
			const start = cursor ? Number(cursor) : 0;
			const pageSize = options.pageSize ?? 1000;
			const page = all.slice(start, start + pageSize);
			const truncated = start + page.length < all.length;
			return {
				objects: page.map((object) => ({
					key: object.key,
					etag: object.etag,
					uploaded: object.uploaded,
					customMetadata:
						include?.includes('customMetadata') && !options.omitListMetadata ? { ...object.customMetadata } : undefined,
				})),
				truncated,
				cursor: truncated ? String(start + page.length) : undefined,
			};
		},
		async get(key) {
			operations.get.push(key);
			if (options.getReturnsNull?.has(key)) {
				return null;
			}
			const object = objects.get(key);
			if (!object) {
				return null;
			}
			return {
				...object,
				text: async () => object.body,
			};
		},
		async put(key, body, putOptions = {}) {
			operations.put.push({ key, body, options: putOptions });
			if (options.putReturnsNull?.has(key)) {
				return null;
			}
			const existing = objects.get(key);
			if (putOptions.onlyIf?.etagMatches !== undefined && existing?.etag !== putOptions.onlyIf.etagMatches) {
				return null;
			}
			const stored = {
				key,
				body,
				etag: `etag-next-${++etagCounter}`,
				uploaded: existing?.uploaded ?? new Date('2024-01-01T00:00:00.000Z'),
				customMetadata: putOptions.customMetadata ?? {},
				httpMetadata: putOptions.httpMetadata ?? {},
			};
			objects.set(key, stored);
			return stored;
		},
	};
}

test('backfill inline metadata script constants match the runtime', () => {
	assert.equal(SIDECAR_INLINE_METADATA_KEY, SOURCE_INLINE_METADATA_KEY);
	assert.equal(SIDECAR_INLINE_METADATA_KEY, 'sidecar');
	assert.equal(SIDECAR_INLINE_METADATA_MAX_BYTES, 4096);
});

test('resolveSidecarPrefix matches the Worker sidecar prefix fallback', () => {
	assert.equal(resolveSidecarPrefix('/.__custom__/'), '.__custom__');
	assert.equal(resolveSidecarPrefix('custom'), '.__sidecar__');
	assert.equal(resolveSidecarPrefix(''), '.__sidecar__');
	assert.equal(resolveSidecarPrefix(undefined), '.__sidecar__');
});

test('backfill log lines escape control characters in sidecar keys', () => {
	assert.equal(
		formatBackfillLogLine('update', '.__sidecar__/a\nb\u001b[2J.json', 'ok'),
		'[update] .__sidecar__/a\\u000ab\\u001b[2J.json ok\n',
	);
});

test('backfillInlineSidecars stores inline metadata while preserving body and metadata', async () => {
	const rootBody = JSON.stringify({
		kind: 'directory',
		props: {
			dead_property: JSON.stringify({
				namespaceURI: 'DAV:',
				localName: 'displayname',
				prefix: null,
				valueXml: 'Docs',
			}),
		},
		uploaded: '2024-01-01T00:00:00.000Z',
	});
	const fileBody = JSON.stringify({ kind: 'file', locks: [] });
	const objects = new Map();
	const root = addSidecar(objects, '.__sidecar__/docs.json', rootBody, { keep: '1', sidecar: 'broken' });
	const file = addSidecar(objects, '.__sidecar__/docs/readme.txt.json', fileBody);
	addSidecar(objects, '.__sidecar__/.lock-mutation-guards/abc123', 'guard');
	const rootEtag = root.etag;
	const fileEtag = file.etag;
	const bucket = createBackfillBucket(objects, { pageSize: 1 });
	const logs = [];

	const summary = await backfillInlineSidecars(bucket, {
		log: (...parts) => logs.push(parts.join(' ')),
	});

	assert.deepEqual(summary, {
		scannedSidecars: 2,
		skippedByPrefix: 0,
		alreadyInline: 0,
		updated: 2,
		skippedOversized: 0,
		skippedMissing: 0,
		conflicts: 0,
	});
	assert.equal(bucket.operations.list, 3);
	assert.deepEqual(bucket.operations.get, ['.__sidecar__/docs.json', '.__sidecar__/docs/readme.txt.json']);
	assert.equal(bucket.operations.put.length, 2);
	const rootPut = bucket.operations.put.find((entry) => entry.key === '.__sidecar__/docs.json');
	assert.equal(rootPut.body, rootBody);
	assert.deepEqual(rootPut.options.customMetadata, { keep: '1', sidecar: rootBody });
	assert.deepEqual(rootPut.options.httpMetadata, { contentType: 'application/json' });
	assert.deepEqual(rootPut.options.onlyIf, { etagMatches: rootEtag });
	const filePut = bucket.operations.put.find((entry) => entry.key === '.__sidecar__/docs/readme.txt.json');
	assert.equal(filePut.body, fileBody);
	assert.deepEqual(filePut.options.customMetadata, { sidecar: fileBody });
	assert.deepEqual(filePut.options.onlyIf, { etagMatches: fileEtag });
	assert.equal(objects.get('.__sidecar__/docs.json').customMetadata.sidecar, rootBody);
	assert.equal(objects.get('.__sidecar__/docs/readme.txt.json').customMetadata.sidecar, fileBody);
	assert.deepEqual(logs, [
		'update .__sidecar__/docs.json (inline metadata, 182 bytes)',
		'update .__sidecar__/docs/readme.txt.json (inline metadata, 26 bytes)',
	]);
	assert.equal(objects.has('.__sidecar__/.lock-mutation-guards/abc123'), true);

	const secondSummary = await backfillInlineSidecars(bucket, {
		log: (...parts) => logs.push(parts.join(' ')),
	});
	assert.deepEqual(secondSummary, {
		scannedSidecars: 2,
		skippedByPrefix: 0,
		alreadyInline: 2,
		updated: 0,
		skippedOversized: 0,
		skippedMissing: 0,
		conflicts: 0,
	});
	assert.equal(bucket.operations.put.length, 2);
});

test('getInlineMetadataBackfill honors the exact inline metadata byte limit', () => {
	const prefix = '{"kind":"file","pad":"';
	const suffix = '"}';
	const exactBody = `${prefix}${'x'.repeat(SIDECAR_INLINE_METADATA_MAX_BYTES - prefix.length - suffix.length)}${suffix}`;
	const oversizedBody = `${exactBody.slice(0, -2)}x"}`;

	assert.equal(new TextEncoder().encode(exactBody).byteLength, 4096);
	assert.equal(new TextEncoder().encode(oversizedBody).byteLength, 4097);
	assert.equal(getInlineMetadataBackfill({ customMetadata: {} }, exactBody).action, 'update');
	assert.deepEqual(getInlineMetadataBackfill({ customMetadata: {} }, oversizedBody), {
		action: 'oversized',
		bytes: 4097,
	});
	assert.deepEqual(getInlineMetadataBackfill({ customMetadata: {} }, '{'), {
		action: 'conflict',
		reason: 'invalid sidecar body',
	});
	assert.deepEqual(
		getInlineMetadataBackfill({ customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: '{"kind":"file"}' } }, 'not-json'),
		{ action: 'already-inline' },
	);
});

test('backfillInlineSidecars skips oversized bodies and reports invalid bodies as conflicts', async () => {
	const prefix = '{"kind":"file","pad":"';
	const suffix = '"}';
	const oversizedBody = `${prefix}${'x'.repeat(4097 - prefix.length - suffix.length)}${suffix}`;
	const validBody = '{"kind":"directory"}';
	const objects = new Map();
	addSidecar(objects, '.__sidecar__/oversized.json', oversizedBody);
	addSidecar(objects, '.__sidecar__/invalid.json', 'not-json');
	addSidecar(objects, '.__sidecar__/wrong-kind.json', '{"kind":"other"}');
	addSidecar(objects, '.__sidecar__/valid.json', validBody);
	const bucket = createBackfillBucket(objects);
	const logs = [];

	const summary = await backfillInlineSidecars(bucket, {
		log: (...parts) => logs.push(parts.join(' ')),
	});

	assert.deepEqual(summary, {
		scannedSidecars: 4,
		skippedByPrefix: 0,
		alreadyInline: 0,
		updated: 1,
		skippedOversized: 1,
		skippedMissing: 0,
		conflicts: 2,
	});
	assert.deepEqual(
		bucket.operations.put.map((entry) => entry.key),
		['.__sidecar__/valid.json'],
	);
	assert.equal(objects.get('.__sidecar__/valid.json').customMetadata.sidecar, validBody);
	assert.equal(objects.get('.__sidecar__/oversized.json').customMetadata.sidecar, undefined);
	assert.deepEqual(logs, [
		'skip .__sidecar__/oversized.json (body 4097 bytes exceeds inline limit)',
		'conflict .__sidecar__/invalid.json (invalid sidecar body)',
		'conflict .__sidecar__/wrong-kind.json (invalid sidecar body)',
		'update .__sidecar__/valid.json (inline metadata, 20 bytes)',
	]);
});

test('backfillInlineSidecars supports prefix filtering and dry-run plans without writing', async () => {
	const objects = new Map();
	addSidecar(objects, '.__sidecar__/docs.json', '{"kind":"directory"}');
	addSidecar(objects, '.__sidecar__/docs/deep.json', '{"kind":"directory"}');
	addSidecar(objects, '.__sidecar__/docs2/other.json', '{"kind":"directory"}');
	addSidecar(objects, '.__sidecar__/notes.json', '{"kind":"directory"}');
	const bucket = createBackfillBucket(objects);
	const logs = [];

	const summary = await backfillInlineSidecars(bucket, {
		prefix: '/docs/',
		dryRun: true,
		log: (...parts) => logs.push(parts.join(' ')),
	});

	assert.deepEqual(summary, {
		scannedSidecars: 2,
		skippedByPrefix: 1,
		alreadyInline: 0,
		updated: 2,
		skippedOversized: 0,
		skippedMissing: 0,
		conflicts: 0,
	});
	assert.deepEqual(bucket.operations.get, ['.__sidecar__/docs.json', '.__sidecar__/docs/deep.json']);
	assert.equal(bucket.operations.put.length, 0);
	assert.equal(objects.get('.__sidecar__/docs.json').customMetadata.sidecar, undefined);
	assert.deepEqual(logs, [
		'plan .__sidecar__/docs.json (inline metadata, 20 bytes)',
		'plan .__sidecar__/docs/deep.json (inline metadata, 20 bytes)',
	]);
});

test('backfillInlineSidecars applies the runtime sidecar prefix fallback', async () => {
	const objects = new Map();
	addSidecar(objects, '.__sidecar__/docs.json', '{"kind":"directory"}');
	addSidecar(objects, 'custom/docs.json', '{"kind":"directory"}');
	const bucket = createBackfillBucket(objects);

	const summary = await backfillInlineSidecars(bucket, {
		log: () => {},
		sidecarPrefix: 'custom',
	});

	assert.deepEqual(summary, {
		scannedSidecars: 1,
		skippedByPrefix: 0,
		alreadyInline: 0,
		updated: 1,
		skippedOversized: 0,
		skippedMissing: 0,
		conflicts: 0,
	});
	assert.deepEqual(
		bucket.operations.put.map((entry) => entry.key),
		['.__sidecar__/docs.json'],
	);
	assert.equal(objects.get('custom/docs.json').customMetadata.sidecar, undefined);
});

test('backfillInlineSidecars reports missing objects and ETag conflicts', async () => {
	const body = '{"kind":"directory"}';
	const objects = new Map();
	addSidecar(objects, '.__sidecar__/gone.json', body);
	addSidecar(objects, '.__sidecar__/raced.json', body);
	addSidecar(objects, '.__sidecar__/ok.json', body);
	const bucket = createBackfillBucket(objects, {
		getReturnsNull: new Set(['.__sidecar__/gone.json']),
		putReturnsNull: new Set(['.__sidecar__/raced.json']),
	});
	const logs = [];

	const summary = await backfillInlineSidecars(bucket, {
		log: (...parts) => logs.push(parts.join(' ')),
	});

	assert.deepEqual(summary, {
		scannedSidecars: 3,
		skippedByPrefix: 0,
		alreadyInline: 0,
		updated: 1,
		skippedOversized: 0,
		skippedMissing: 1,
		conflicts: 1,
	});
	assert.deepEqual(logs, [
		'skip .__sidecar__/gone.json (object disappeared)',
		'conflict .__sidecar__/raced.json (etag changed during backfill)',
		'update .__sidecar__/ok.json (inline metadata, 20 bytes)',
	]);
	assert.equal(objects.get('.__sidecar__/raced.json').customMetadata.sidecar, undefined);
	assert.equal(objects.get('.__sidecar__/ok.json').customMetadata.sidecar, body);
});
