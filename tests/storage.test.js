import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	getDirectorySidecarKey,
	SIDECAR_INLINE_METADATA_KEY,
	serializeResourceSidecar,
} from '../src/domain/directories.js';
import {
	deleteDirectorySidecars,
	readResourceListing,
	resolveResource,
	transferDirectoryResources,
} from '../src/domain/storage.js';
import { DIRECTORY_TRANSFER_CONCURRENCY } from '../src/shared/constants.js';

function createCollectionObject(key) {
	return {
		key,
		size: 0,
		etag: 'etag',
		uploaded: new Date('2024-01-01T00:00:00.000Z'),
		httpMetadata: {},
		customMetadata: { resourcetype: '<collection />' },
	};
}

function createPlainObject(key) {
	return {
		key,
		size: 1,
		etag: 'etag',
		uploaded: new Date('2024-01-01T00:00:00.000Z'),
		httpMetadata: {},
		customMetadata: {},
	};
}

function createTransferBucket(objects, overrides = {}) {
	const operations = { get: [], put: [], delete: [] };
	return {
		objects,
		operations,
		async head(key) {
			return objects.get(key) ?? null;
		},
		async get(key) {
			operations.get.push(key);
			if (overrides.get) {
				return overrides.get(key, objects);
			}
			const object = objects.get(key);
			return object ? { ...object, body: new Uint8Array([1]) } : null;
		},
		async put(key, value, options) {
			operations.put.push(key);
			if (overrides.put) {
				return overrides.put(key, value, options, objects);
			}
			objects.set(key, createPlainObject(key));
		},
		async delete(keys) {
			for (const key of [].concat(keys)) {
				operations.delete.push(key);
				objects.delete(key);
			}
		},
		async list(options = {}) {
			const prefix = options.prefix ?? '';
			return {
				objects: [...objects.values()].filter((object) => object.key.startsWith(prefix)),
				truncated: false,
			};
		},
	};
}

function createInlineDirectorySidecar(resourcePath) {
	const key = getDirectorySidecarKey(resourcePath);
	return [
		key,
		{
			...createPlainObject(key),
			customMetadata: {
				[SIDECAR_INLINE_METADATA_KEY]: serializeResourceSidecar({ kind: 'directory' }),
			},
		},
	];
}

test('transferDirectoryResources does not write partial targets when a descendant source is missing', async () => {
	const objects = new Map([
		['docs', createCollectionObject('docs')],
		['docs/a.txt', createPlainObject('docs/a.txt')],
		['docs/b.txt', createPlainObject('docs/b.txt')],
	]);
	const operations = { put: [], delete: [] };
	const bucket = {
		objects,
		operations,
		async head(key) {
			return objects.get(key) ?? null;
		},
		async get(key) {
			if (key === 'docs/b.txt') {
				return null;
			}
			const object = objects.get(key);
			if (!object) {
				return null;
			}
			return {
				body: new Uint8Array([1]),
				httpMetadata: object.httpMetadata,
			};
		},
		async put(key) {
			operations.put.push(key);
			objects.set(key, createPlainObject(key));
		},
		async delete(keys) {
			for (const key of [].concat(keys)) {
				operations.delete.push(key);
				objects.delete(key);
			}
		},
		async list(options = {}) {
			const prefix = options.prefix ?? '';
			return {
				objects: [...objects.values()].filter((object) => object.key.startsWith(prefix) && object.key !== 'docs'),
				truncated: false,
			};
		},
	};

	const transferred = await transferDirectoryResources(bucket, 'docs', 'archive', () => ({}));

	assert.equal(transferred, false);
	assert.ok(operations.delete.includes('archive/a.txt'), '已写入目标应被回滚删除');
	assert.equal(objects.has('archive/a.txt'), false);
});

test('transferDirectoryResources bounds concurrent file transfers', async () => {
	const objects = new Map([['docs', createCollectionObject('docs')]]);
	for (let index = 0; index < 10; index++) {
		const key = `docs/file${index}.txt`;
		objects.set(key, createPlainObject(key));
	}
	let active = 0;
	let maxActive = 0;
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const bucket = createTransferBucket(objects, {
		async get(key) {
			active++;
			maxActive = Math.max(maxActive, active);
			try {
				await sleep(5);
				const object = objects.get(key);
				return object ? { ...object, body: new Uint8Array([1]) } : null;
			} finally {
				active--;
			}
		},
		async put(key) {
			active++;
			maxActive = Math.max(maxActive, active);
			try {
				await sleep(10);
				objects.set(key, createPlainObject(key));
			} finally {
				active--;
			}
		},
	});

	const transferred = await transferDirectoryResources(bucket, 'docs', 'archive', () => ({}));

	assert.equal(transferred, true);
	assert.equal(maxActive, DIRECTORY_TRANSFER_CONCURRENCY);
	for (let index = 0; index < 10; index++) {
		assert.ok(objects.has(`archive/file${index}.txt`));
	}
});

test('transferDirectoryResources bounds concurrent directory sidecar writes', async () => {
	const objects = new Map([createInlineDirectorySidecar('docs')]);
	for (let index = 0; index < 10; index++) {
		objects.set(...createInlineDirectorySidecar(`docs/dir${index}`));
	}
	let activePuts = 0;
	let maxActivePuts = 0;
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const bucket = createTransferBucket(objects, {
		async put(key) {
			activePuts++;
			maxActivePuts = Math.max(maxActivePuts, activePuts);
			try {
				await sleep(5);
				objects.set(key, createPlainObject(key));
			} finally {
				activePuts--;
			}
		},
	});

	const transferred = await transferDirectoryResources(bucket, 'docs', 'archive', () => ({}));

	assert.equal(transferred, true);
	assert.equal(maxActivePuts, DIRECTORY_TRANSFER_CONCURRENCY);
	assert.equal(bucket.operations.get.length, 0);
	assert.ok(objects.has(getDirectorySidecarKey('archive')));
	for (let index = 0; index < 10; index++) {
		assert.ok(objects.has(getDirectorySidecarKey(`archive/dir${index}`)));
	}
});

test('transferDirectoryResources waits for in-flight writes before rolling back on missing source', async () => {
	const objects = new Map([['docs', createCollectionObject('docs')]]);
	for (let index = 0; index < 6; index++) {
		const key = `docs/f${index}.txt`;
		objects.set(key, createPlainObject(key));
	}
	const putCalls = [];
	const cancelled = [];
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const bucket = createTransferBucket(objects, {
		async get(key) {
			if (key === 'docs/f0.txt') {
				return { ...objects.get(key), body: new Uint8Array([1]) };
			}
			if (key === 'docs/f1.txt') {
				await sleep(5);
				return null;
			}
			await sleep(20);
			return { ...objects.get(key), body: new ReadableStream({ cancel: () => cancelled.push(key) }) };
		},
		async put(key) {
			putCalls.push(key);
			if (key === 'archive/f0.txt') {
				await sleep(30);
			}
			objects.set(key, createPlainObject(key));
		},
	});

	const transferred = await transferDirectoryResources(bucket, 'docs', 'archive', () => ({}));

	assert.equal(transferred, false);
	assert.deepEqual(putCalls, ['archive/f0.txt']);
	assert.deepEqual(bucket.operations.delete, ['archive/f0.txt']);
	assert.equal(objects.has('archive/f0.txt'), false);
	assert.deepEqual(cancelled.sort(), ['docs/f2.txt', 'docs/f3.txt']);
	assert.equal(bucket.operations.get.includes('docs/f4.txt'), false);
});

test('transferDirectoryResources waits for in-flight writes before rollback when a write fails', async () => {
	const objects = new Map([['docs', createCollectionObject('docs')]]);
	for (let index = 0; index < 4; index++) {
		const key = `docs/f${index}.txt`;
		objects.set(key, createPlainObject(key));
	}
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const bucket = createTransferBucket(objects, {
		async put(key) {
			if (key === 'archive/f0.txt') {
				await sleep(20);
			} else if (key === 'archive/f1.txt') {
				await sleep(5);
				throw new Error('put failed');
			} else {
				await sleep(10);
			}
			objects.set(key, createPlainObject(key));
		},
	});

	await assert.rejects(
		transferDirectoryResources(bucket, 'docs', 'archive', () => ({})),
		/put failed/,
	);

	assert.deepEqual(
		new Set(bucket.operations.put),
		new Set(['archive/f0.txt', 'archive/f1.txt', 'archive/f2.txt', 'archive/f3.txt']),
	);
	assert.deepEqual(new Set(bucket.operations.delete), new Set(['archive/f0.txt', 'archive/f2.txt', 'archive/f3.txt']));
	for (let index = 0; index < 4; index++) {
		assert.equal(objects.has(`archive/f${index}.txt`), false);
	}
});

function createLargeDirectory(count, overrides) {
	const objects = new Map([createInlineDirectorySidecar('docs'), createInlineDirectorySidecar('docs-old')]);
	for (let i = 1; i < count; i++) objects.set(...createInlineDirectorySidecar(`docs/d${i}`));
	const bucket = createTransferBucket(objects, overrides);
	const list = bucket.list;
	bucket.list = async (options) => {
		const { objects } = await list(options);
		const start = Number(options.cursor ?? 0);
		const end = start + 1000;
		return {
			objects: objects.slice(start, end),
			truncated: end < objects.length,
			cursor: end < objects.length ? String(end) : undefined,
		};
	};
	const remove = bucket.delete;
	const batches = [];
	bucket.delete = async (keys) => {
		assert.ok(keys.length > 0 && keys.length <= 1000, `invalid batch size: ${keys.length}`);
		batches.push(keys.length);
		if (overrides?.failBatch === batches.length) throw new Error('batch failed');
		await remove(keys);
	};
	return { bucket, batches, objects };
}

for (const [count, expected] of [
	[999, [999]],
	[1000, [1000]],
	[1001, [1000, 1]],
	[2001, [1000, 1000, 1]],
]) {
	test(`deleteDirectorySidecars deletes ${count} keys in bounded batches without touching siblings`, async () => {
		const { bucket, batches, objects } = createLargeDirectory(count);
		await deleteDirectorySidecars(bucket, 'docs');
		assert.deepEqual(batches, expected);
		assert.deepEqual([...objects.keys()], [getDirectorySidecarKey('docs-old')]);
	});
}

test('MOVE leaves all targets intact and stops source cleanup if the second delete fails', async () => {
	const { bucket, batches, objects } = createLargeDirectory(2001, { failBatch: 2 });
	await assert.rejects(
		transferDirectoryResources(bucket, 'docs', 'archive', () => ({}), undefined, { deleteSource: true }),
		/batch failed/,
	);
	assert.deepEqual(batches, [1000, 1000]);
	assert.ok(objects.has(getDirectorySidecarKey('docs')));
	assert.ok(objects.has(getDirectorySidecarKey('docs-old')));
	assert.equal([...objects.keys()].filter((key) => key.startsWith('.__sidecar__/archive/')).length, 2000);
	assert.ok(objects.has(getDirectorySidecarKey('archive')));
});

test('MOVE rolls back more than 1000 completed writes without deleting sources on write failure', async () => {
	let writes = 0;
	const { bucket, batches, objects } = createLargeDirectory(1002, {
		async put(key, _value, _options, store) {
			if (++writes === 1002) throw new Error('last write failed');
			store.set(key, createPlainObject(key));
		},
	});
	const sources = [...objects.keys()];
	await assert.rejects(
		transferDirectoryResources(bucket, 'docs', 'archive', () => ({}), undefined, { deleteSource: true }),
		/last write failed/,
	);
	assert.deepEqual(batches, [1000, 1]);
	assert.deepEqual([...objects.keys()], sources);
});

test('transfer reports both write and rollback failures and preserves the source', async (t) => {
	let writes = 0;
	const { bucket, objects } = createLargeDirectory(2, {
		failBatch: 1,
		async put(key, _value, _options, store) {
			if (++writes === 2) throw new Error('write failed');
			store.set(key, createPlainObject(key));
		},
	});
	const log = t.mock.method(console, 'error', () => {});
	await assert.rejects(
		transferDirectoryResources(bucket, 'docs', 'archive', () => ({}), undefined, { deleteSource: true }),
		(error) => {
			assert.ok(error instanceof AggregateError);
			assert.deepEqual(
				error.errors.map((entry) => entry.message),
				['write failed', 'batch failed'],
			);
			return true;
		},
	);
	assert.equal(log.mock.callCount(), 1);
	assert.ok(objects.has(getDirectorySidecarKey('docs')));
	assert.ok(objects.has(getDirectorySidecarKey('docs/d1')));
});

test('directory listing fails closed if a truncated R2 page repeats its cursor', async () => {
	let calls = 0;
	const bucket = {
		async list() {
			assert.ok(++calls <= 2, 'repeated a stalled page');
			return { objects: [], truncated: true, cursor: 'stalled' };
		},
	};
	await assert.rejects(readResourceListing(bucket, ''), /cursor/i);
	assert.equal(calls, 2);
});

test('resolveResource retries transient R2 list errors for implicit collections', async () => {
	let listCalls = 0;
	let loggedErrors = [];
	let originalConsoleError = console.error;
	console.error = (...args) => loggedErrors.push(args);

	try {
		let resolved = await resolveResource(
			{
				async head() {
					return null;
				},
				async get() {
					return null;
				},
				async list() {
					listCalls++;
					if (listCalls === 1) {
						throw new Error('list: Unspecified error (0)');
					}
					return {
						objects: [createPlainObject('docs/file.txt')],
						truncated: false,
					};
				},
			},
			'docs',
		);

		assert.equal(listCalls, 2);
		assert.deepEqual(resolved, { object: null, isCollection: true });
		assert.equal(loggedErrors.length, 1);
	} finally {
		console.error = originalConsoleError;
	}
});

test('readResourceListing rethrows non-retryable R2 list errors', async () => {
	let errors = [];
	let originalConsoleError = console.error;
	console.error = (...args) => errors.push(args);

	try {
		await assert.rejects(
			readResourceListing(
				{
					async list() {
						throw new Error('list: Access denied');
					},
				},
				'',
			),
			/Access denied/,
		);

		assert.equal(errors.length, 1);
	} finally {
		console.error = originalConsoleError;
	}
});
