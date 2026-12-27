import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
	putResourceSidecar,
	readDirectorySidecarState,
	SIDECAR_INLINE_METADATA_KEY as SOURCE_INLINE_METADATA_KEY,
} from '../src/domain/directories.js';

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
				uploaded: new Date('2026-01-01T00:00:00.000Z'),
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

test('backfill skips sidecars representing the reserved namespace but not similar names', async () => {
	const objects = new Map();
	const body = '{"kind":"directory"}';
	for (const path of ['.private/meta', '.private/meta/hidden', '.private/metadata']) {
		addSidecar(objects, `.private/meta/${path}.json`, body);
	}
	const bucket = createBackfillBucket(objects);
	const summary = await backfillInlineSidecars(bucket, { sidecarPrefix: '.private/meta', log() {} });
	assert.equal(summary.updated, 1);
	assert.deepEqual(bucket.operations.get, ['.private/meta/.private/metadata.json']);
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

test('backfill pins the original Worker directory time in both representations and runs only once', async () => {
	const objects = new Map();
	const key = '.__sidecar__/docs.json';
	const legacy = addSidecar(objects, key, '{"kind":"directory","extra":"保留"}', { keep: 'yes' });
	const bucket = createBackfillBucket(objects);
	const before = await readDirectorySidecarState(bucket, key);
	assert.deepEqual(before.uploaded, legacy.uploaded);
	assert.equal((await backfillInlineSidecars(bucket, { log() {} })).updated, 1);
	const stored = objects.get(key);
	assert.notDeepEqual(stored.uploaded, legacy.uploaded);
	assert.deepEqual((await readDirectorySidecarState(bucket, key)).uploaded, before.uploaded);
	assert.deepEqual(JSON.parse(stored.body), {
		kind: 'directory',
		extra: '保留',
		uploaded: legacy.uploaded.toISOString(),
	});
	assert.deepEqual(stored.customMetadata, { keep: 'yes', sidecar: stored.body });
	assert.equal((await backfillInlineSidecars(bucket, { log() {} })).alreadyInline, 1);
	assert.equal(bucket.operations.put.length, 1);
});

test('backfill assesses the byte limit after adding the missing directory time', async () => {
	const objects = new Map();
	const body = JSON.stringify({ kind: 'directory', pad: '汉'.repeat(1350) });
	const item = addSidecar(objects, '.__sidecar__/near-limit.json', body);
	const bucket = createBackfillBucket(objects);
	assert.ok(Buffer.byteLength(body) < 4096);
	assert.equal((await backfillInlineSidecars(bucket, { log() {} })).skippedOversized, 1);
	assert.equal(objects.get(item.key), item);
	assert.equal(bucket.operations.put.length, 0);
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

test('backfill budgets the merged metadata keys and values after pinning time, including wide strings', async () => {
	const objects = new Map();
	const pad = (length, char) => {
		const body = JSON.stringify({ kind: 'directory', pad: char });
		return body.replace('"}', `${'x'.repeat(length - Buffer.byteLength(body))}"}`);
	};
	const add = (name, body, metadata) => addSidecar(objects, `.__sidecar__/${name}.json`, body, metadata);
	const wide = add('wide', pad(4057, '汉'));
	const extra = add('extra', pad(4058, ''), { x: 'y'.repeat(4089) });
	const utf8 = add('utf8', pad(4058, ''), { x: 'é'.repeat(2045) });
	const wideKey = add('wide-key', pad(4058, ''), { ['汉' + 'x'.repeat(2044)]: 'x' });
	const exact = add('exact', pad(4058, ''), { x: 'y'.repeat(4088), sidecar: 'broken' });
	const safe = add('safe', pad(4056, '汉'));
	const bucket = createBackfillBucket(objects);
	for (const dryRun of [true, false]) {
		const result = await backfillInlineSidecars(bucket, { dryRun, log() {} });
		assert.equal(result.skippedOversized, 4);
		assert.equal(result.updated, 2);
		if (dryRun) assert.equal(bucket.operations.put.length, 0);
	}
	for (const item of [wide, extra, utf8, wideKey]) assert.equal(objects.get(item.key), item);
	assert.equal(Buffer.byteLength(objects.get(safe.key).customMetadata.sidecar), 4094);
	assert.equal(Buffer.byteLength(objects.get(exact.key).customMetadata.sidecar), 4096);
	assert.equal(objects.get(exact.key).customMetadata.x, exact.customMetadata.x);
});

test('backfill skips only explicit R2 metadata-size rejections and continues without rewriting that object', async () => {
	const objects = new Map();
	const rejected = addSidecar(objects, '.__sidecar__/a.json', '{"kind":"file"}', { keep: 'yes' });
	const next = addSidecar(objects, '.__sidecar__/b.json', '{"kind":"file"}');
	const bucket = createBackfillBucket(objects);
	const put = bucket.put;
	let attempts = 0;
	bucket.put = async (key, ...args) => {
		if (key !== rejected.key) return put(key, ...args);
		attempts++;
		throw new Error('put: Your metadata headers exceed the maximum allowed metadata size. (10012)');
	};
	const summary = await backfillInlineSidecars(bucket, { log() {} });
	assert.equal(summary.updated, 1);
	assert.equal(summary.skippedOversized, 1);
	assert.equal(attempts, 1);
	assert.equal(objects.get(rejected.key), rejected);
	assert.equal(objects.get(next.key).customMetadata.sidecar, next.body);
	for (const message of ['unrelated failure for key 10012', 'unrelated failure reading metadata for key (10012)']) {
		bucket.put = async () => {
			throw new Error(message);
		};
		await assert.rejects(backfillInlineSidecars(bucket, { log() {} }), /unrelated failure/);
	}
});

test('Worker body-only fallback keeps conditions and other metadata without reviving a stale inline value', async () => {
	const objects = new Map();
	const key = '.__sidecar__/docs.json';
	const initial = addSidecar(objects, key, '{"kind":"directory"}');
	const bucket = createBackfillBucket(objects);
	const put = bucket.put;
	const options = { onlyIf: { etagMatches: initial.etag }, customMetadata: { keep: 'yes', sidecar: initial.body } };
	let attempts = 0;
	bucket.put = async (key, body, opts) => {
		assert.deepEqual(opts.onlyIf, options.onlyIf);
		assert.equal(opts.customMetadata.keep, 'yes');
		if (++attempts === 1) {
			assert.equal(opts.customMetadata.sidecar, body);
			throw new Error('put: Your metadata headers exceed the maximum allowed metadata size. (10012)');
		}
		return put(key, body, opts);
	};
	const uploaded = new Date('2020-01-01T00:00:00Z');
	const stored = await putResourceSidecar(bucket, key, { kind: 'directory', uploaded }, options);
	assert.equal(attempts, 2);
	assert.deepEqual(stored.customMetadata, { keep: 'yes' });
	assert.equal(options.customMetadata.sidecar, initial.body);
	assert.deepEqual((await readDirectorySidecarState(bucket, key)).uploaded, uploaded);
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
	assert.deepEqual(JSON.parse(objects.get('.__sidecar__/valid.json').customMetadata.sidecar), {
		kind: 'directory',
		uploaded: '2024-01-01T00:00:00.000Z',
	});
	assert.equal(objects.get('.__sidecar__/oversized.json').customMetadata.sidecar, undefined);
	assert.deepEqual(logs, [
		'skip .__sidecar__/oversized.json (body 4097 bytes exceeds inline limit)',
		'conflict .__sidecar__/invalid.json (invalid sidecar body)',
		'conflict .__sidecar__/wrong-kind.json (invalid sidecar body)',
		'update .__sidecar__/valid.json (inline metadata, 58 bytes)',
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
		'plan .__sidecar__/docs.json (inline metadata, 58 bytes)',
		'plan .__sidecar__/docs/deep.json (inline metadata, 58 bytes)',
	]);
});

test('explicit slash backfills the root and descendants without changing other namespaces or MOVE records', async () => {
	const objects = new Map();
	for (const key of [
		'.meta/.json',
		'.meta/docs.json',
		'.meta/docs/child.json',
		'.meta2/docs.json',
		'.meta/docs/.move-pending',
	]) {
		addSidecar(objects, key, '{"kind":"directory"}');
	}
	const bucket = createBackfillBucket(objects, { pageSize: 1 });
	const summary = await backfillInlineSidecars(bucket, { prefix: '/', sidecarPrefix: '/.meta/', log() {} });
	assert.equal(summary.updated, 3);
	assert.deepEqual(bucket.operations.get, ['.meta/.json', '.meta/docs.json', '.meta/docs/child.json']);
	assert.equal(objects.get('.meta2/docs.json').customMetadata.sidecar, undefined);
	assert.equal(objects.get('.meta/docs/.move-pending').customMetadata.sidecar, undefined);
});

test('backfill rejects explicit invalid configuration before touching even the default namespace', async () => {
	const objects = new Map();
	addSidecar(objects, '.__sidecar__/docs.json', '{"kind":"directory"}');
	addSidecar(objects, 'custom/docs.json', '{"kind":"directory"}');
	const bucket = createBackfillBucket(objects);

	for (const sidecarPrefix of ['custom', '', '/', '.', '..', '.meta/../docs', 42, null]) {
		await assert.rejects(backfillInlineSidecars(bucket, { sidecarPrefix, log() {} }), /SIDECAR_PREFIX/);
	}
	assert.deepEqual(bucket.operations, { list: 0, get: [], put: [] });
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
		'update .__sidecar__/ok.json (inline metadata, 58 bytes)',
	]);
	assert.equal(objects.get('.__sidecar__/raced.json').customMetadata.sidecar, undefined);
	assert.equal(
		JSON.parse(objects.get('.__sidecar__/ok.json').customMetadata.sidecar).uploaded,
		'2024-01-01T00:00:00.000Z',
	);
});
