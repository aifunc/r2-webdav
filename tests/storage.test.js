import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	getDirectorySidecarKey,
	SIDECAR_INLINE_METADATA_KEY,
	serializeResourceSidecar,
} from '../src/domain/directories.js';
import { listCollectionChildren, resolveResource, transferDirectoryResources } from '../src/domain/storage.js';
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
			return { ...objects.get(key), body: new Uint8Array([1]) };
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

test('listCollectionChildren rethrows non-retryable R2 list errors', async () => {
	let errors = [];
	let originalConsoleError = console.error;
	console.error = (...args) => errors.push(args);

	try {
		await assert.rejects(async () => {
			for await (let _entry of listCollectionChildren(
				{
					async list() {
						throw new Error('list: Access denied');
					},
				},
				'docs',
			)) {
				assert.fail('iterator should not yield entries');
			}
		}, /Access denied/);

		assert.equal(errors.length, 1);
	} finally {
		console.error = originalConsoleError;
	}
});
