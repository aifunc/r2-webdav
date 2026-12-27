import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { readDirectorySidecarState, readLegacyDirectoryMarker } from '../src/domain/directories.js';
import { createRequestReadCacheBucket } from '../src/domain/request-cache.js';
import { handleCopy, handleMove } from '../src/webdav/index.js';

const { migrateDirectorySidecars } = await import(
	pathToFileURL(path.resolve('scripts/migrate-directory-sidecars.mjs')).href
);
const apply = { sidecarPrefix: '/.meta/', writesPaused: true, log() {} };
const destination = '.meta/docs.json';

const migration = 'migrate-directory-sidecars.mjs';
const backfill = 'backfill-inline-sidecar-metadata.mjs';

function maintenanceCli(t) {
	const cwd = mkdtempSync(path.join(realpathSync('.tmp'), 'maintenance-'));
	t.after(() => {
		assert.equal(realpathSync(cwd), cwd);
		rmSync(cwd, { recursive: true });
	});
	writeFileSync(
		path.join(cwd, 'wrangler.toml'),
		`name = "maintenance-test"
compatibility_date = "2023-10-16"
[[r2_buckets]]
binding = "bucket"
bucket_name = "main-check"
preview_bucket_name = "preview-check"
`,
	);
	return (script, ...args) =>
		spawnSync(process.execPath, [path.resolve('scripts', script), ...args], {
			cwd,
			encoding: 'utf8',
			env: { PATH: process.env.PATH, HOME: cwd, XDG_CONFIG_HOME: cwd, TMPDIR: cwd, WRANGLER_SEND_METRICS: 'false' },
		});
}

test('maintenance CLIs reject missing or unknown arguments and reserve write confirmation for migration', (t) => {
	const run = maintenanceCli(t);
	for (const script of [migration, backfill]) {
		const help = run(script, '--help');
		assert.equal(help.status, 0);
		assert.equal(help.stderr, '');
		assert.ok(help.stdout.startsWith(`Usage: node scripts/${script}`));
		assert.equal(help.stdout.includes('--confirm-writes-paused'), script === migration);
		for (const [args, error] of [
			[['--prefix', '--dry-run'], 'Missing value for --prefix'],
			[['constructor', '--help'], 'Unknown option: constructor'],
		]) {
			const invalid = run(script, ...args);
			assert.equal(invalid.status, 1, script);
			assert.equal(invalid.stderr, `${error}\n${help.stdout}`);
			assert.equal(invalid.stdout, '');
		}
	}
	const unconfirmed = run(migration, '--allow-local');
	assert.equal(unconfirmed.status, 1);
	assert.match(unconfirmed.stderr, /Pause all writes.*--confirm-writes-paused/);
	const invalid = run(backfill, '--confirm-writes-paused', '--help');
	assert.equal(invalid.status, 1);
	assert.match(invalid.stderr, /^Unknown option: --confirm-writes-paused/);
});

test('both maintenance CLIs reject a different preview bucket before opening storage', (t) => {
	const run = maintenanceCli(t);
	for (const script of [migration, backfill]) {
		const result = run(script, '--config', 'wrangler.toml', '--binding', 'bucket', '--dry-run', '--allow-local');
		assert.equal(result.status, 1, script);
		assert.match(result.stderr, /preview_bucket_name/);
		assert.doesNotMatch(result.stdout, /Scanned/);
	}
});

function createBucket() {
	const objects = new Map();
	const mutations = [];
	let version = 0;
	function seed(key, body, customMetadata = {}) {
		const object = {
			key,
			body,
			size: Buffer.byteLength(body),
			etag: `etag-${body}`,
			version: String(++version),
			uploaded: new Date('2024-01-01T00:00:00Z'),
			customMetadata,
			httpMetadata: {},
		};
		objects.set(key, object);
		return object;
	}
	const marker = seed('docs', '', { resourcetype: '<collection />' });
	return {
		objects,
		marker,
		mutations,
		seed,
		async list({ prefix, include = [] }) {
			const listed = [...objects.values()]
				.filter((item) => item.key.startsWith(prefix))
				.map((item) => ({
					...item,
					customMetadata: include.includes('customMetadata') ? item.customMetadata : undefined,
					httpMetadata: include.includes('httpMetadata') ? item.httpMetadata : undefined,
				}));
			return { objects: listed, truncated: false };
		},
		async head(key) {
			return objects.get(key) ?? null;
		},
		async get(key) {
			const item = objects.get(key);
			return item ? { ...item, text: async () => item.body } : null;
		},
		async put(key, body, options = {}) {
			mutations.push(['put', key]);
			if (options.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
			return seed(key, body, options.customMetadata);
		},
		async delete(keys) {
			for (const key of Array.isArray(keys) ? keys : [keys]) {
				mutations.push(['delete', key]);
				objects.delete(key);
			}
		},
	};
}

function transfer(bucket, method, headers = {}) {
	const request = new Request('http://example.com/docs/', {
		method,
		headers: { Destination: '/archive/', ...headers },
	});
	const handler = method === 'MOVE' ? handleMove : handleCopy;
	return handler(request, bucket, { sidecarPrefix: '.meta' });
}

const propertyKey = 'dead_property:urn%3Atest:name';
const property = { namespaceURI: 'urn:test', localName: 'name', prefix: null, valueXml: '值' };
const activeLock = {
	token: 'legacy-lock',
	depth: 'infinity',
	scope: 'exclusive',
	timeout: 'Second-60',
	root: '/docs/',
	expiresAt: Date.now() + 600_000,
};

async function assertRefused(bucket, operation, key) {
	const before = structuredClone(bucket.objects);
	if (operation === 'COPY' || operation === 'MOVE') {
		const response = await transfer(bucket, operation);
		assert.equal(response.status, 409, `${operation} ${key}`);
	} else {
		const result = await migrateDirectorySidecars(bucket, { ...apply, prefix: key, dryRun: operation === 'dry-run' });
		assert.equal(result.conflicts, 1, `${operation} ${key}`);
		assert.equal(result.writtenSidecars, 0);
		assert.equal(result.deletedLegacyMarkers, 0);
	}
	assert.deepEqual(bucket.mutations, []);
	assert.deepEqual(bucket.objects, before);
}

for (const operation of ['dry-run', 'apply', 'COPY', 'MOVE']) {
	test(`${operation} rejects ambiguous and normalized timestamps even when Date.parse matches the marker`, async () => {
		for (const uploaded of ['2024-01-01T08:00:00', '2024-01-01', '2024-02-31T00:00:00Z', '2024-01-01T00:00:00.0001Z']) {
			const bucket = createBucket();
			bucket.marker.uploaded = new Date(uploaded);
			bucket.seed(destination, JSON.stringify({ kind: 'directory', uploaded }));
			await assertRefused(bucket, operation, 'docs');
		}
	});

	test(`${operation} checks raw sidecar, inline, props and effective time before retiring a marker`, async () => {
		for (const [fields, customMetadata] of [
			[{ unknown: true }],
			[{ uploaded: '2024-01-01T00:00:00.001Z' }],
			[{ props: { [propertyKey]: { ...property, valueXml: '<broken>' } } }],
			[{ props: { [propertyKey]: { ...property, attributes: { 'xml:lang': 'fr' } } } }],
			[{ locks: [{ ...activeLock, expiresAt: 1, extra: 'keep' }] }],
			[{}, { sidecar: '{"kind":"file"}' }],
			[{}, { other: 'keep' }],
		]) {
			for (const key of ['docs', 'docs/sub']) {
				const bucket = createBucket();
				const marker = bucket.seed(key, '', { ...bucket.marker.customMetadata });
				if (fields.props) marker.customMetadata[propertyKey] = JSON.stringify(property);
				bucket.seed(`.meta/${key}.json`, JSON.stringify({ kind: 'directory', ...fields }), customMetadata);
				await assertRefused(bucket, operation, key);
			}
		}
	});

	test(`${operation} keeps the authoritative sidecar of a scrubbed marker, including XML attributes and lock`, async () => {
		const bucket = createBucket();
		const props = { [propertyKey]: { ...property, attributes: { 'xml:lang': 'zh-CN' } } };
		const body = JSON.stringify({
			kind: 'directory',
			props,
			locks: [activeLock],
			uploaded: '2024-01-01T08:00:00+08:00',
		});
		const existing = bucket.seed(destination, body, { sidecar: body });
		existing.uploaded = new Date('2025-01-01T00:00:00Z');
		if (operation === 'MOVE' || operation === 'COPY') {
			const response = await transfer(bucket, operation, { If: `(<urn:uuid:${activeLock.token}>)` });
			assert.equal(response.status, 201);
			const target = await readDirectorySidecarState(bucket, '.meta/archive.json');
			assert.deepEqual(target.uploaded, bucket.marker.uploaded);
			assert.deepEqual(target.sidecar.uploaded, bucket.marker.uploaded);
			assert.deepEqual(target.sidecar.props, props);
			assert.deepEqual(
				target.sidecar.locks,
				operation === 'COPY' ? undefined : [{ ...activeLock, owner: undefined, root: '/archive/' }],
			);
		} else {
			const summary = await migrateDirectorySidecars(bucket, { ...apply, dryRun: operation === 'dry-run' });
			assert.equal(summary.conflicts, 0);
			assert.equal(summary.validatedSidecars, 1);
			assert.equal(summary.deletedLegacyMarkers, 1);
			assert.equal(bucket.objects.get(destination), existing);
		}
		assert.equal(bucket.objects.has('docs'), operation === 'COPY' || operation === 'dry-run');
	});

	test(`${operation} refuses markers with unreadable XML or a mismatched property key`, async () => {
		for (const change of [
			{ valueXml: '<broken>' },
			{ valueXml: '</extra>' },
			{ valueXml: '<child attr="<"/>' },
			{ valueXml: '<x:unknown />' },
			{ valueXml: '<response xmlns="DAV:" />' },
			{ attributes: { 'xml:lang': '\0' } },
			{ localName: 'not a name' },
			{ localName: 'other' },
			{ prefix: 'xmlns' },
			{ unknownField: 'retain' },
		]) {
			for (const existing of [false, true]) {
				const bucket = createBucket();
				const value = { ...property, ...change };
				bucket.marker.customMetadata[propertyKey] = JSON.stringify(value);
				if (existing) bucket.seed(destination, JSON.stringify({ kind: 'directory', props: { [propertyKey]: value } }));
				await assertRefused(bucket, operation, 'docs');
			}
		}
	});

	test(`${operation} refuses non-canonical R2 marker keys before any write`, async () => {
		for (const key of ['docs/a\\b', 'docs/a\0b', 'docs//a', 'docs/./a', 'docs/../a']) {
			const bucket = createBucket();
			bucket.seed(key, '', bucket.marker.customMetadata);
			await assertRefused(bucket, operation, key);
		}
	});

	test(`${operation} keeps legacy markers with HTTP or unmapped metadata, even with sidecars`, async () => {
		for (const fields of [
			{ httpMetadata: { contentLanguage: 'zh-CN', contentType: 'httpd/unix-directory' } },
			{ httpMetadata: { contentLanguage: 'zh-CN' } },
			{ httpMetadata: { contentType: 'httpd/unix-directory' } },
			{ httpMetadata: { cacheExpiry: new Date('2030-01-01T00:00:00Z') } },
			{ customMetadata: { resourcetype: '<collection />', projectcode: 'ABC' } },
		]) {
			for (const key of ['docs/nested', 'docs']) {
				for (const existing of [false, true]) {
					const bucket = createBucket();
					Object.assign(bucket.seed(key, '', bucket.marker.customMetadata), fields);
					if (existing) bucket.seed(`.meta/${key}.json`, '{"kind":"directory"}');
					bucket.seed('docs/a', 'new');
					bucket.seed('archive/a', 'keep');
					await assertRefused(bucket, operation, key);
				}
			}
		}
	});
}

for (const operation of ['dry-run', 'apply', 'MOVE']) {
	test(`${operation} cannot retire a marker or a paired sidecar with no observable version`, async () => {
		for (const key of ['docs', destination]) {
			const bucket = createBucket();
			bucket.seed(destination, '{"kind":"directory"}');
			delete bucket.objects.get(key).version;
			await assertRefused(bucket, operation, 'docs');
		}
	});
}

test('MOVE rejects a new lock between the recursive authorization scan and the raw sidecar check', async () => {
	const bucket = createBucket();
	const key = '.meta/docs/sub.json';
	const body = '{"kind":"directory"}';
	bucket.seed('docs/sub', '', bucket.marker.customMetadata);
	bucket.seed(key, body, { sidecar: body });
	const list = bucket.list;
	bucket.list = async (options) => {
		const page = await list(options);
		if (options.prefix === '.meta/docs/') {
			const updated = JSON.stringify({ kind: 'directory', locks: [{ ...activeLock, root: '/docs/sub/' }] });
			bucket.seed(key, updated, { sidecar: updated });
		}
		return page;
	};
	const response = await transfer(createRequestReadCacheBucket(bucket), 'MOVE');
	assert.equal(response.status, 409);
	assert.ok(bucket.objects.has('docs/sub'));
	assert.ok(bucket.objects.has(key));
	assert.deepEqual(bucket.mutations, []);
});

test('MOVE rechecks original and target versions through the request cache before deleting anything', async () => {
	for (const prefix of ['docs', 'docs/sub']) {
		const sidecar = `.meta/${prefix}.json`;
		const target = sidecar.replace('docs', 'archive');
		for (const changed of [prefix, sidecar, target, 'new sidecar']) {
			const bucket = createBucket();
			bucket.seed(prefix, '', bucket.marker.customMetadata);
			if (changed !== 'new sidecar') bucket.seed(sidecar, '{"kind":"directory"}');
			const put = bucket.put;
			bucket.put = async (...args) => {
				const written = await put(...args);
				if (args[0] === target) {
					if (changed === 'new sidecar') bucket.seed(sidecar, '{"kind":"directory"}');
					else {
						const item = bucket.objects.get(changed);
						bucket.seed(changed, item.body, item.customMetadata);
					}
				}
				return written;
			};
			const response = await transfer(createRequestReadCacheBucket(bucket), 'MOVE');
			assert.equal(response.status, 409, changed);
			assert.equal(
				bucket.mutations.some(([operation]) => operation === 'delete'),
				false,
			);
			for (const key of [prefix, sidecar, target]) assert.ok(bucket.objects.has(key));
		}
	}
});

for (const operation of ['MOVE', 'migration']) {
	test(`${operation} cancels an untrusted read-back stream on version conflict and keeps both keys`, async () => {
		const bucket = createBucket();
		const target = operation === 'MOVE' ? '.meta/archive.json' : destination;
		const get = bucket.get;
		let cancelled = 0;
		bucket.get = async (key) => {
			const object = await get(key);
			if (key !== target || !object) return object;
			return {
				...object,
				version: 'replacement',
				body: new ReadableStream({
					cancel() {
						cancelled++;
						throw new Error('cancellation failed');
					},
				}),
				text: () => assert.fail('must not consume an unrelated version'),
			};
		};
		if (operation === 'MOVE') assert.equal((await transfer(bucket, 'MOVE')).status, 409);
		else assert.equal((await migrateDirectorySidecars(bucket, apply)).conflicts, 1);
		assert.equal(cancelled, 1);
		assert.equal(bucket.objects.get('docs'), bucket.marker);
		assert.ok(bucket.objects.has(target));
		assert.deepEqual(bucket.mutations, [['put', target]]);
	});
}

test('MOVE verifies both stored representations even when PUT and GET report the same version', async () => {
	for (const change of ['body', 'inline', 'both']) {
		const bucket = createBucket();
		bucket.marker.customMetadata.lock_records = JSON.stringify([activeLock]);
		const put = bucket.put;
		bucket.put = (key, body, options) => {
			const withoutLock = JSON.stringify({ kind: 'directory', uploaded: bucket.marker.uploaded });
			if (change !== 'body') options.customMetadata.sidecar = withoutLock;
			return put(key, change === 'inline' ? body : withoutLock, options);
		};
		const response = await transfer(bucket, 'MOVE', { If: `(<urn:uuid:${activeLock.token}>)` });
		assert.equal(response.status, 409, change);
		assert.equal(bucket.objects.get('docs'), bucket.marker);
	}
});

test('migration requires confirmed downtime for apply, not dry-run; invalid prefixes never reach R2', async () => {
	const bucket = createBucket();
	const plan = await migrateDirectorySidecars(bucket, { dryRun: true, log() {} });
	assert.equal(plan.writtenSidecars, 1);
	assert.deepEqual(bucket.mutations, []);
	await assert.rejects(migrateDirectorySidecars({}, { ...apply, writesPaused: false }), /--confirm-writes-paused/);
	await assert.rejects(migrateDirectorySidecars({}, { ...apply, sidecarPrefix: 'custom' }), /SIDECAR_PREFIX/);
});

test('migration preserves ownerless locks and properties; cleanup accepts reordered locks but not changed props', async () => {
	const bucket = createBucket();
	const lock = {
		token: 'shared-1',
		owner: null,
		scope: 'shared',
		depth: 'infinity',
		root: '/docs/',
		timeout: 'Second-600',
		expiresAt: Date.now() + 600_000,
	};
	const metadata = bucket.marker.customMetadata;
	metadata.lock_records = JSON.stringify([lock, { ...lock, token: 'shared-2', owner: 'Alice' }]);
	const propertyKey = 'dead_property:urn%3Atest:name';
	const property = {
		namespaceURI: 'urn:test',
		localName: 'name',
		prefix: null,
		valueXml: '值',
	};
	metadata[propertyKey] = JSON.stringify(property);
	const legacy = readLegacyDirectoryMarker(metadata);
	const remove = bucket.delete;
	bucket.delete = async () => {
		throw new Error('interrupted');
	};
	await assert.rejects(migrateDirectorySidecars(bucket, apply), /interrupted/);
	const state = await readDirectorySidecarState(bucket, destination);
	assert.equal(state.sidecar.locks.length, 2);
	for (const expected of legacy.locks) {
		assert.deepEqual(
			state.sidecar.locks.find((entry) => entry.token === expected.token),
			{ ...expected, owner: expected.owner ?? undefined },
		);
	}
	assert.deepEqual(state.sidecar.props, legacy.props);
	assert.deepEqual(state.uploaded, bucket.marker.uploaded);
	assert.deepEqual(bucket.mutations, [['put', destination]]);
	bucket.delete = remove;

	bucket.seed('docs', '', { ...metadata, [propertyKey]: JSON.stringify({ ...property, valueXml: 'changed' }) });
	assert.equal((await migrateDirectorySidecars(bucket, apply)).conflicts, 1);
	assert.deepEqual(bucket.mutations, [['put', destination]]);

	bucket.seed('docs', '', { ...metadata, lock_records: JSON.stringify(JSON.parse(metadata.lock_records).reverse()) });
	const retry = await migrateDirectorySidecars(bucket, apply);
	assert.equal(retry.validatedSidecars, 1);
	assert.equal(retry.deletedLegacyMarkers, 1);
	assert.deepEqual(bucket.mutations, [
		['put', destination],
		['delete', 'docs'],
	]);
});

test('migration keeps unmapped metadata and malformed records intact and continues with safe markers', async () => {
	const bucket = createBucket();
	const cases = [
		{ businessField: 'retain' },
		{ 'dead_property:urn%3Atest:name': '{' },
		{ 'dead_property:bad': '{}' },
		{ lock_records: 'not-json' },
		{ lock_records: JSON.stringify([{ token: 'a' }, {}]) },
		{ lock_records: JSON.stringify([{ token: 'a', owner: 123 }]) },
		{ lock_records: JSON.stringify([{ token: 'a', extra: 'retain' }]) },
		{ lock_records: '[]', lock_token: 'a' },
		{ lock_scope: 'shared' },
		{ lock_token: 'a', lock_expires_at: 'not-a-time' },
		{ lock_token: 'a', lock_depth: 'unknown' },
	];
	for (const [i, custom] of cases.entries())
		bucket.seed(`unsafe-${i}`, '', { ...bucket.marker.customMetadata, ...custom });
	bucket.seed('.meta/unsafe-0.json', '{"kind":"directory"}');
	for (const dryRun of [true, false]) {
		const result = await migrateDirectorySidecars(bucket, { ...apply, dryRun });
		assert.equal(result.conflicts, cases.length);
		assert.equal(result.deletedLegacyMarkers, 1);
		assert.equal(result.writtenSidecars, 1);
		if (dryRun) assert.deepEqual(bucket.mutations, []);
	}
	assert.deepEqual(bucket.mutations, [
		['put', destination],
		['delete', 'docs'],
	]);
});

test('migration preserves a concurrent sidecar creation and leaves the marker for inspection', async () => {
	const bucket = createBucket();
	bucket.get = async (key) => {
		bucket.seed(key, '{"kind":"file"}');
		return null;
	};
	const summary = await migrateDirectorySidecars(bucket, apply);
	assert.equal(bucket.objects.get(destination).body, '{"kind":"file"}');
	assert.equal(bucket.objects.get('docs'), bucket.marker);
	assert.equal(summary.conflicts, 1);
	assert.equal(summary.writtenSidecars, 0);
	assert.equal(summary.deletedLegacyMarkers, 0);
});

test('migration detects a file replacing a marker between LIST and creation even with the same ETag', async () => {
	const bucket = createBucket();
	bucket.get = async () => {
		bucket.seed('docs', '');
		return null;
	};
	const summary = await migrateDirectorySidecars(bucket, apply);
	assert.deepEqual(bucket.mutations, []);
	assert.equal(bucket.objects.get('docs').etag, bucket.marker.etag);
	assert.equal(summary.conflicts, 1);
});

test('migration rechecks both versions before deleting after creation or matching a prior sidecar', async () => {
	for (const existing of [false, true]) {
		for (const changed of ['docs', destination]) {
			const bucket = createBucket();
			const replace = () => {
				const item = bucket.objects.get(changed);
				bucket.seed(changed, item.body, item.customMetadata);
			};
			if (existing) {
				bucket.seed(destination, '{"kind":"directory"}');
				const get = bucket.get;
				bucket.get = async (key) => {
					const result = await get(key);
					replace();
					return result;
				};
			} else {
				const put = bucket.put;
				bucket.put = async (...args) => {
					const result = await put(...args);
					replace();
					return result;
				};
			}
			const summary = await migrateDirectorySidecars(bucket, apply);
			assert.equal(summary.conflicts, 1, `existing=${existing} changed=${changed}`);
			assert.equal(summary.deletedLegacyMarkers, 0);
			assert.equal(summary.writtenSidecars, existing ? 0 : 1);
			assert.deepEqual([...bucket.objects.keys()], ['docs', destination]);
		}
	}
});

test('migration checks stored content and inline metadata before deleting even when PUT and HEAD versions agree', async () => {
	for (const change of ['body', 'inline', 'both']) {
		const bucket = createBucket();
		bucket.marker.customMetadata.lock_token = 'legacy';
		const put = bucket.put;
		bucket.put = async (key, body, options) => {
			const withoutLock = JSON.stringify({ kind: 'directory', uploaded: bucket.marker.uploaded });
			if (change !== 'body') options.customMetadata.sidecar = withoutLock;
			return put(key, change === 'inline' ? body : withoutLock, options);
		};
		const result = await migrateDirectorySidecars(bucket, apply);
		assert.equal(result.conflicts, 1, change);
		assert.equal(result.writtenSidecars, 1);
		assert.equal(result.deletedLegacyMarkers, 0);
		assert.equal(bucket.objects.get('docs'), bucket.marker);
	}
});

test('migration retries a rejected inline write once without metadata and keeps create-only protection', async () => {
	for (const concurrent of [false, true]) {
		const bucket = createBucket();
		const put = bucket.put;
		let attempts = 0;
		bucket.put = async (key, body, options) => {
			assert.deepEqual(options.onlyIf, { etagDoesNotMatch: '*' });
			if (++attempts === 1) {
				assert.equal(options.customMetadata.sidecar, body);
				if (concurrent) bucket.seed(key, '{"kind":"file"}');
				throw Object.assign(new Error('Metadata too large'), { code: 10012 });
			}
			assert.equal(options.customMetadata?.sidecar, undefined);
			return put(key, body, options);
		};
		const result = await migrateDirectorySidecars(bucket, apply);
		assert.equal(attempts, 2);
		assert.equal(result.conflicts, concurrent ? 1 : 0);
		assert.equal(bucket.objects.has('docs'), concurrent);
		if (concurrent) assert.equal(bucket.objects.get(destination).body, '{"kind":"file"}');
		else assert.deepEqual((await readDirectorySidecarState(bucket, destination)).uploaded, bucket.marker.uploaded);
	}
});

test('interrupted migration creates one inline sidecar and resumes cleanup without rewriting it', async () => {
	const bucket = createBucket();
	const remove = bucket.delete;
	bucket.delete = async () => {
		throw new Error('cleanup interrupted');
	};
	await assert.rejects(migrateDirectorySidecars(bucket, apply), /cleanup interrupted/);
	const target = bucket.objects.get(destination);
	assert.equal(target.customMetadata.sidecar, target.body);
	assert.deepEqual(JSON.parse(target.body), { kind: 'directory', uploaded: bucket.marker.uploaded.toISOString() });
	assert.equal(bucket.objects.get('docs'), bucket.marker);
	bucket.delete = remove;
	const retry = await migrateDirectorySidecars(bucket, apply);
	assert.equal(retry.validatedSidecars, 1);
	assert.equal(retry.deletedLegacyMarkers, 1);
	assert.equal(retry.conflicts, 0);
	assert.equal((await migrateDirectorySidecars(bucket, apply)).legacyMarkers, 0);
	assert.deepEqual(bucket.mutations, [
		['put', destination],
		['delete', 'docs'],
	]);
	assert.equal(bucket.objects.get(destination), target);
});

test('migration does not delete a marker when inline metadata contradicts the target body', async () => {
	const bucket = createBucket();
	bucket.seed(destination, '{"kind":"directory"}', { sidecar: '{"kind":"file"}' });
	const summary = await migrateDirectorySidecars(bucket, apply);
	assert.equal(summary.conflicts, 1);
	assert.deepEqual(bucket.mutations, []);
});

test('existing sidecars must match the effective Worker time and cannot contain ignored data', async () => {
	for (const [fields, matches] of [
		[{}, false],
		[{ uploaded: '2024-01-01T00:00:00.001Z' }, false],
		[{ uploaded: 'invalid' }, false],
		[{ uploaded: '2024-01-01T08:00:00+08:00', props: { lost: null } }, false],
		[{ uploaded: '2024-01-01T08:00:00+08:00', locks: [{ token: 'a', owner: null }] }, false],
		[{ uploaded: '2024-01-01T08:00:00+08:00' }, true],
	]) {
		const bucket = createBucket();
		const target = bucket.seed(destination, JSON.stringify({ kind: 'directory', ...fields }));
		target.uploaded = new Date('2025-01-01T00:00:00Z');
		for (const dryRun of [true, false]) {
			const result = await migrateDirectorySidecars(bucket, { ...apply, dryRun });
			assert.equal(result.conflicts, matches ? 0 : 1, JSON.stringify(fields));
			assert.equal(result.deletedLegacyMarkers, matches ? 1 : 0);
		}
		assert.deepEqual(bucket.mutations, matches ? [['delete', 'docs']] : []);
	}
});

test('missing or invalid source time prevents both migration planning and writes', async () => {
	for (const date of [undefined, new Date(NaN)]) {
		const bucket = createBucket();
		bucket.marker.uploaded = date;
		for (const dryRun of [true, false]) {
			assert.equal((await migrateDirectorySidecars(bucket, { ...apply, dryRun })).conflicts, 1);
		}
		assert.deepEqual(bucket.mutations, []);
	}
});

test('migration treats slash as root and matches a named subtree only on segment boundaries', async () => {
	const bucket = createBucket();
	for (const key of ['docs/child', 'docs2', '.meta/internal']) bucket.seed(key, '', bucket.marker.customMetadata);
	const plan = await migrateDirectorySidecars(bucket, { ...apply, prefix: '/', dryRun: true });
	assert.equal(plan.legacyMarkers, 3);
	assert.deepEqual(bucket.mutations, []);
	const scoped = await migrateDirectorySidecars(bucket, { ...apply, prefix: '/docs/' });
	assert.equal(scoped.deletedLegacyMarkers, 2);
	assert.deepEqual([...bucket.objects.keys()], ['docs2', '.meta/internal', destination, '.meta/docs/child.json']);
});

test('migration keeps nonempty markers and ambiguous keys instead of discarding data or merging paths', async () => {
	const bucket = createBucket();
	bucket.seed('docs', 'not a placeholder', bucket.marker.customMetadata);
	bucket.seed('docs/', '', bucket.marker.customMetadata);
	bucket.seed('/docs', '', bucket.marker.customMetadata);
	for (const dryRun of [true, false]) {
		const summary = await migrateDirectorySidecars(bucket, { ...apply, dryRun });
		assert.equal(summary.conflicts, 3);
		assert.equal(summary.deletedLegacyMarkers, 0);
	}
	assert.deepEqual(bucket.mutations, []);
});
