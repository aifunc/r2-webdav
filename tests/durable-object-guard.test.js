import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { dispatchHandler } from '../src/app/dispatch.js';
import { MutationGuardDurableObject } from '../src/domain/mutation-guard.js';
import {
	acquireResourceMutationGuard,
	createGuardAwareBucket,
	LockMutationGuardLostError,
} from '../src/domain/locks.js';

function createState() {
	let values = new Map();
	return {
		storage: {
			async get(key) {
				return values.get(key);
			},
			async put(key, value) {
				values.set(key, value);
			},
			async delete(key) {
				return values.delete(key);
			},
			async list(options = {}) {
				let prefix = options.prefix ?? '';
				let listed = new Map();
				for (let [key, value] of values) {
					if (key.startsWith(prefix)) {
						listed.set(key, value);
					}
				}
				return listed;
			},
			async setAlarm() {},
		},
		async blockConcurrencyWhile(callback) {
			return callback();
		},
	};
}

function guardRequest(path, body) {
	return new Request(`https://mutation-guard${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
}

function createGuard() {
	return new MutationGuardDurableObject(createState(), {});
}

function guardNamespace(intercept, guard = createGuard()) {
	const stub = {
		fetch(url, init) {
			const request = new Request(url, init);
			return intercept(new URL(url).pathname, () => guard.fetch(request));
		},
	};
	return { idFromName: () => 'global', get: () => stub };
}

const lockBody = '<lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>';

function emptyBucket(t) {
	return {
		head: async () => null,
		get: async () => null,
		list: async () => ({ objects: [], delimitedPrefixes: [], truncated: false }),
		put: t.mock.fn(async (key) => ({ key, etag: 'v1', uploaded: new Date() })),
		delete: t.mock.fn(),
	};
}

async function assertGuardRejection(t, namespace, status) {
	for (const init of [
		{ method: 'PUT', body: 'content' },
		{ method: 'LOCK', body: lockBody },
		{ method: 'UNLOCK', headers: { 'Lock-Token': '<urn:uuid:example>' } },
	]) {
		const bucket = emptyBucket(t);
		const response = await dispatchHandler(new Request('https://dav/file', init), bucket, undefined, namespace);
		assert.equal(response.status, status, init.method);
		assert.equal(bucket.put.mock.callCount() + bucket.delete.mock.callCount(), 0, init.method);
	}
}

test('PUT, LOCK and UNLOCK report only a coordinator conflict as locked', async (t) => {
	const guard = createGuard();
	const held = await guard.fetch(guardRequest('/acquire', { requests: [{ path: 'file', mode: 'exclusive' }] }));
	assert.equal(held.status, 200);
	await assertGuardRejection(
		t,
		guardNamespace((path, send) => send(), guard),
		423,
	);
	for (const status of [400, 500, 503]) {
		await assertGuardRejection(
			t,
			guardNamespace(() => new Response(null, { status })),
			503,
		);
	}
});

test('an absent acquisition result is not a path conflict', async () => {
	const state = createState();
	state.blockConcurrencyWhile = async () => undefined;
	const guard = new MutationGuardDurableObject(state, {});
	const result = await guard.fetch(guardRequest('/acquire', { requests: [{ path: 'file', mode: 'exclusive' }] }));
	assert.equal(result.status, 503);
});

test('coordinator lookup and transport failures deny writes as unavailable', async (t) => {
	const fail = () => {
		throw new Error('coordinator unreachable');
	};
	await assertGuardRejection(t, { idFromName: () => 'global', get: fail }, 503);
	await assertGuardRejection(t, { idFromName: fail }, 503);
	await assertGuardRejection(
		t,
		guardNamespace(async () => fail()),
		503,
	);
});

test('an invalid acquisition response never grants write access', async (t) => {
	for (const body of ['{"token":""}', '{"token":"  "}', '{"token":1}', '{}', 'null', '{']) {
		await assertGuardRejection(
			t,
			guardNamespace(() => new Response(body)),
			503,
		);
	}
	await assertGuardRejection(
		t,
		guardNamespace(() => Response.json({ token: crypto.randomUUID() }, { status: 202 })),
		503,
	);
});

for (const stalled of ['headers', 'body']) {
	test(`a stalled acquire response (${stalled}) cannot outlive the 5s RPC budget or authorize a late PUT`, async (t) => {
		t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
		const headers = Promise.withResolvers();
		let body;
		const response = new Response(
			new ReadableStream({
				start(controller) {
					body = controller;
				},
			}),
		);
		const bucket = emptyBucket(t);
		const namespace = guardNamespace(() => headers.promise);
		const request = new Request('https://dav/file', { method: 'PUT', body: 'content' });
		let status;
		const pending = dispatchHandler(request, bucket, undefined, namespace).then((result) => (status = result.status));
		await nextTurn();
		t.mock.timers.tick(4_000);
		if (stalled === 'body') headers.resolve(response);
		await nextTurn();
		t.mock.timers.tick(999);
		await nextTurn();
		assert.equal(status, undefined);
		t.mock.timers.tick(1);
		await nextTurn();
		assert.equal(status, 503);
		await pending;
		headers.resolve(response);
		body.enqueue(new TextEncoder().encode(JSON.stringify({ token: crypto.randomUUID() })));
		body.close();
		await nextTurn();
		assert.equal(bucket.put.mock.callCount() + bucket.delete.mock.callCount(), 0);
	});
}

test('an acquire response past its deadline cannot authorize a PUT before the timeout callback runs', async (t) => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
	const namespace = guardNamespace(async (path, send) => {
		const response = await send();
		if (path === '/acquire') t.mock.timers.setTime(5_001);
		return response;
	});
	const bucket = emptyBucket(t);
	const request = new Request('https://dav/file', { method: 'PUT', body: 'content' });
	const response = await dispatchHandler(request, bucket, undefined, namespace);
	assert.equal(response.status, 503);
	assert.equal(bucket.put.mock.callCount() + bucket.delete.mock.callCount(), 0);
});

test('LOCK losing its lease after creating a placeholder neither stores a lock nor deletes the file', async (t) => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
	const bucket = emptyBucket(t);
	const calls = [];
	const namespace = guardNamespace((path, send) => {
		calls.push(path);
		return send();
	});
	bucket.put.mock.mockImplementationOnce(async (key) => {
		const file = { key, size: 0, etag: 'created', uploaded: new Date() };
		t.mock.timers.setTime(120_001);
		return file;
	});
	const request = new Request('https://dav/file', { method: 'LOCK', body: lockBody });
	const response = await dispatchHandler(request, bucket, undefined, namespace);
	assert.equal(response.status, 503);
	assert.equal(response.headers.has('Lock-Token'), false);
	assert.deepEqual(
		bucket.put.mock.calls.map((call) => call.arguments),
		[['file', new Uint8Array(), { onlyIf: { etagDoesNotMatch: '*' } }]],
	);
	assert.equal(bucket.delete.mock.callCount(), 0);
	assert.deepEqual(calls, ['/acquire', '/release']);
});

test('a stalled renewal cannot authorize writes after another client acquires the same path', async (t) => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
	const pending = Promise.withResolvers();
	let renewals = 0;
	const namespace = guardNamespace((path, send) => {
		if (path !== '/renew') return send();
		renewals++;
		return pending.promise;
	});
	const bucket = { put: t.mock.fn(), delete: t.mock.fn() };
	const acquire = () => acquireResourceMutationGuard(bucket, 'docs/a', undefined, namespace);
	const first = await acquire();
	const guarded = createGuardAwareBucket(bucket, first);
	t.mock.timers.tick(30_000);
	assert.equal(renewals, 1);
	// 模拟计时器尚未调度，不能仅依赖续租超时回调拦截写入。
	t.mock.timers.setTime(121_000);
	const second = await acquire();
	assert.equal(second.isLost(), false);
	try {
		assert.throws(() => guarded.put('docs/a', 'stale'), LockMutationGuardLostError);
		assert.throws(() => guarded.delete('docs/a'), LockMutationGuardLostError);
		assert.equal(bucket.put.mock.callCount() + bucket.delete.mock.callCount(), 0);
	} finally {
		pending.resolve(new Response(null, { status: 404 }));
		await first.release();
		await second.release();
	}
});

test('only a timely renewal extends the lease, measured from the start of the RPC', async (t) => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
	const pending = Promise.withResolvers();
	const namespace = guardNamespace((path, send) => (path === '/renew' ? pending.promise : send()));
	const guard = await acquireResourceMutationGuard({}, 'file', undefined, namespace);
	t.mock.timers.tick(30_000);
	t.mock.timers.setTime(31_000);
	pending.resolve(new Response(null, { status: 204 }));
	await nextTurn();
	t.mock.timers.setTime(149_999);
	assert.equal(guard.isLost(), false);
	t.mock.timers.setTime(150_000);
	assert.equal(guard.isLost(), true);
	await guard.release();
});

test('a late renewal response cannot revive a guard even before the next write', async (t) => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
	const pending = Promise.withResolvers();
	const namespace = guardNamespace((path, send) => (path === '/renew' ? pending.promise : send()));
	const guard = await acquireResourceMutationGuard({}, 'file', undefined, namespace);
	t.mock.timers.tick(30_000);
	t.mock.timers.setTime(120_000);
	pending.resolve(new Response(null, { status: 204 }));
	await nextTurn();
	assert.equal(guard.isLost(), true);
	await guard.release();
});

test('hung renewal and release RPCs have bounded waits even if the transport ignores abort', async (t) => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
	const pending = new Promise(() => {});
	const namespace = guardNamespace((path, send) => (path === '/acquire' ? send() : pending));
	const guard = await acquireResourceMutationGuard({}, 'file', undefined, namespace);
	t.mock.timers.tick(30_000);
	for (let i = 0; i < 3; i++) {
		t.mock.timers.tick(5_000);
		await nextTurn();
		t.mock.timers.tick(250);
		await nextTurn();
	}
	assert.equal(guard.isLost(), true);
	let released = false;
	const release = guard.release().then(() => (released = true));
	t.mock.timers.tick(5_000);
	await nextTurn();
	assert.equal(released, true);
	await release;
});

test('durable object guard serializes root against descendants', async () => {
	let guard = createGuard();
	let acquired = await guard.fetch(guardRequest('/acquire', { requests: [{ path: '', mode: 'exclusive' }] }));
	assert.equal(acquired.status, 200);
	let { token } = await acquired.json();

	let blocked = await guard.fetch(guardRequest('/acquire', { requests: [{ path: 'docs', mode: 'shared' }] }));
	assert.equal(blocked.status, 409);

	let released = await guard.fetch(guardRequest('/release', { token }));
	assert.equal(released.status, 204);

	let allowed = await guard.fetch(guardRequest('/acquire', { requests: [{ path: 'docs', mode: 'shared' }] }));
	assert.equal(allowed.status, 200);
});

test('durable object guard shares unrelated sibling paths', async () => {
	let guard = createGuard();
	let first = await guard.fetch(
		guardRequest('/acquire', {
			requests: [
				{ path: '', mode: 'shared' },
				{ path: 'docs/a.txt', mode: 'exclusive' },
			],
		}),
	);
	assert.equal(first.status, 200);

	let sibling = await guard.fetch(
		guardRequest('/acquire', {
			requests: [
				{ path: '', mode: 'shared' },
				{ path: 'docs/b.txt', mode: 'exclusive' },
			],
		}),
	);
	assert.equal(sibling.status, 200);

	let parent = await guard.fetch(guardRequest('/acquire', { requests: [{ path: 'docs', mode: 'exclusive' }] }));
	assert.equal(parent.status, 409);
});

test('durable object guard rejects malformed acquire requests', async () => {
	let guard = createGuard();
	let response = await guard.fetch(guardRequest('/acquire', { requests: [] }));
	assert.equal(response.status, 400);
});

test('durable object guard renews a live token and rejects it after release', async () => {
	let guard = createGuard();
	let acquired = await guard.fetch(guardRequest('/acquire', { requests: [{ path: 'file.txt', mode: 'exclusive' }] }));
	assert.equal(acquired.status, 200);
	let { token } = await acquired.json();

	let renewed = await guard.fetch(guardRequest('/renew', { token }));
	assert.equal(renewed.status, 204);

	let released = await guard.fetch(guardRequest('/release', { token }));
	assert.equal(released.status, 204);

	let expired = await guard.fetch(guardRequest('/renew', { token }));
	assert.equal(expired.status, 404);
});

test('durable object guard rejects a request whose paths exceed the size budget', async () => {
	let guard = createGuard();
	let requests = Array.from({ length: 70 }, (_, index) => ({
		path: `${index}-${'a'.repeat(500)}`,
		mode: 'shared',
	}));
	let response = await guard.fetch(guardRequest('/acquire', { requests }));
	assert.equal(response.status, 400);
});

test('durable object guard rejects new tokens after the active-token cap', async () => {
	let guard = createGuard();
	for (let index = 0; index < 256; index += 1) {
		let response = await guard.fetch(
			guardRequest('/acquire', { requests: [{ path: `file-${index}.txt`, mode: 'exclusive' }] }),
		);
		assert.equal(response.status, 200);
	}

	let overflow = await guard.fetch(
		guardRequest('/acquire', { requests: [{ path: 'file-overflow.txt', mode: 'exclusive' }] }),
	);
	assert.equal(overflow.status, 503);
});
