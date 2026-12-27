import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { parseDirectorySidecar, serializeDirectorySidecar, updateDirectorySidecar } from '../src/domain/directories.js';
import { decodeResourcePath, InvalidResourcePathError } from '../src/domain/path.js';
import { handleDelete, handleGet, handleHead, handleMkcol, handlePut } from '../src/webdav/http/handlers.js';
import worker from '../src/app/worker.js';
import { dispatchHandler } from '../src/app/dispatch.js';
import {
	acquireResourceMutationGuard,
	createGuardAwareBucket,
	LockMutationGuardLostError,
} from '../src/domain/locks.js';
import { handleCopy, handleLock, handleMove, handlePropfind, handleProppatch } from '../src/webdav/index.js';
import {
	getDeadProperties,
	getDeadPropertyKey,
	parseLockRequest,
	parsePropfindRequest,
	parseProppatchRequest,
} from '../src/webdav/xml.js';
import { normalizeDepthHeader, parseOverwriteHeader } from '../src/webdav/responses.js';

let objectVersion = 0;
function createObject(key, options = {}) {
	let bodyText = options.bodyText ?? '';
	return {
		key,
		version: String(++objectVersion),
		size: new TextEncoder().encode(bodyText).byteLength,
		etag: options.etag ?? createHash('md5').update(bodyText).digest('hex'),
		uploaded: options.uploaded ?? new Date('2024-01-01T00:00:00.000Z'),
		httpMetadata: options.httpMetadata ?? {},
		customMetadata: options.customMetadata ?? {},
		bodyText,
	};
}

function createBucket(objects = []) {
	let objectMap = new Map(objects.map((object) => [object.key, object]));
	let operations = { put: [], delete: [] };

	return {
		objects: objectMap,
		operations,
		async head(key) {
			return objectMap.get(key) ?? null;
		},
		async get(key) {
			let object = objectMap.get(key);
			if (object === undefined) {
				return null;
			}
			let body = new TextEncoder().encode(object.bodyText ?? '');
			return {
				...object,
				body,
				text: async () => object.bodyText ?? '',
			};
		},
		async put(key, body, options = {}) {
			let bodyText = typeof body === 'string' ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : '';
			operations.put.push({ key, bodyText, options });
			let object = createObject(key, {
				bodyText,
				httpMetadata: options.httpMetadata,
				customMetadata: options.customMetadata,
			});
			objectMap.set(key, object);
			return object;
		},
		async delete(keys) {
			for (let key of Array.isArray(keys) ? keys : [keys]) {
				operations.delete.push(key);
				objectMap.delete(key);
			}
		},
		async list(options = {}) {
			let prefix = options.prefix ?? '';
			let matches = [...objectMap.values()].filter((object) => object.key.startsWith(prefix));
			if (options.delimiter === undefined) {
				return { objects: matches, truncated: false };
			}
			let objects = [];
			let delimitedPrefixes = new Set();
			for (let object of matches) {
				let remainder = object.key.slice(prefix.length);
				let delimiterIndex = remainder.indexOf(options.delimiter);
				if (delimiterIndex < 0) {
					objects.push(object);
				} else {
					delimitedPrefixes.add(`${prefix}${remainder.slice(0, delimiterIndex + 1)}`);
				}
			}
			return { objects, delimitedPrefixes: [...delimitedPrefixes], truncated: false };
		},
	};
}

function createConditionalBucket(objects = []) {
	let objectMap = new Map(objects.map((object) => [object.key, object]));
	return {
		objects: objectMap,
		async head(key) {
			return objectMap.get(key) ?? null;
		},
		async get(key) {
			let object = objectMap.get(key);
			if (object === undefined) {
				return null;
			}
			let body = new TextEncoder().encode(object.bodyText ?? '');
			return {
				...object,
				body,
				text: async () => object.bodyText ?? '',
			};
		},
		async put(key, body, options = {}) {
			let bodyText = typeof body === 'string' ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : '';
			let existing = objectMap.get(key);
			if (options.onlyIf?.etagDoesNotMatch === '*' && existing !== undefined) {
				return null;
			}
			if (
				options.onlyIf?.etagMatches !== undefined &&
				(existing === undefined || existing.etag !== options.onlyIf.etagMatches)
			) {
				return null;
			}
			let object = createObject(key, {
				bodyText,
				httpMetadata: options.httpMetadata,
				customMetadata: options.customMetadata,
			});
			objectMap.set(key, object);
			return object;
		},
		async delete(keys) {
			for (let key of Array.isArray(keys) ? keys : [keys]) {
				objectMap.delete(key);
			}
		},
		async list(options = {}) {
			let prefix = options.prefix ?? '';
			return { objects: [...objectMap.values()].filter((object) => object.key.startsWith(prefix)), truncated: false };
		},
	};
}

function request(method, path, headers = {}, body) {
	return new Request(`http://example.com/${path}`, {
		method,
		headers,
		...(body === undefined ? {} : { body }),
	});
}

test('depth and overwrite headers are case-insensitive and reject invalid values', () => {
	assert.equal(normalizeDepthHeader('Infinity'), 'infinity');
	assert.equal(normalizeDepthHeader('0'), '0');
	assert.equal(normalizeDepthHeader('1'), '1');
	assert.equal(normalizeDepthHeader('2'), null);
	assert.equal(parseOverwriteHeader(' f '), false);
	assert.equal(parseOverwriteHeader('T'), true);
	assert.equal(parseOverwriteHeader('maybe'), null);
});

test('decodeResourcePath rejects encoded path separators', () => {
	for (let pathname of ['/%2Fdocs/a.txt', '/docs%2Fa.txt', '/docs%5Ca.txt', '/docs%00/a.txt']) {
		assert.throws(() => decodeResourcePath(pathname), InvalidResourcePathError);
	}
	assert.equal(decodeResourcePath('/docs/a.txt'), 'docs/a.txt');
});

for (let [name, handler, depth] of [
	['COPY', handleCopy, '1'],
	['MOVE', handleMove, '1'],
]) {
	test(`${name} rejects Destination fragments but preserves an encoded # in a filename`, async () => {
		const bucket = createBucket([
			createObject('source', { bodyText: 'new' }),
			createObject('target', { bodyText: 'keep' }),
		]);
		const send = (destination) => handler(request(name, 'source', { Destination: destination }), bucket);
		for (const destination of ['/target#section', 'http://example.com/target#', '/target?query#section']) {
			assert.equal((await send(destination)).status, 400, destination);
		}
		assert.deepEqual(bucket.operations, { put: [], delete: [] });
		const response = await send('/target%23section');
		assert.equal(response.status, 201);
		assert.equal(response.headers.get('Location'), '/target%23section');
		assert.equal(bucket.objects.get('target#section').bodyText, 'new');
		assert.equal(bucket.objects.get('target').bodyText, 'keep');
		assert.equal(bucket.objects.has('source'), name === 'COPY');
	});

	test(`${name} invalid collection depth does not delete destination`, async () => {
		let bucket = createBucket([
			createObject('source/a.txt', { bodyText: 'source-data' }),
			createObject('target/important.txt', { bodyText: 'only-copy' }),
		]);
		let response = await handler(
			request(name, 'source/', { Destination: 'http://example.com/target/', Depth: depth }),
			bucket,
		);

		assert.equal(response.status, 400);
		assert.equal(bucket.objects.has('target/important.txt'), true);
		assert.equal(bucket.objects.has('source/a.txt'), true);
		assert.deepEqual(bucket.operations.delete, []);
	});
}

test('MOVE rejects a collection containing a locked descendant', async () => {
	let lock = {
		token: 'child-token',
		scope: 'exclusive',
		depth: '0',
		timeout: 'Second-3600',
		expiresAt: Date.now() + 3600000,
		root: '/docs/child.txt',
	};
	let bucket = createBucket([
		createObject('docs/unlocked.txt', { bodyText: 'keep' }),
		createObject('docs/child.txt', {
			bodyText: 'locked',
			customMetadata: { lock_records: JSON.stringify([lock]) },
		}),
	]);

	let response = await handleMove(request('MOVE', 'docs/', { Destination: 'http://example.com/moved/' }), bucket);

	assert.equal(response.status, 423);
	assert.deepEqual(bucket.operations.delete, []);
	assert.equal(bucket.objects.has('docs/child.txt'), true);
});

test('stale If and If-Match preconditions block DELETE and PROPPATCH', async () => {
	let deleteBucket = createBucket([createObject('file.txt', { bodyText: 'data' })]);
	let deleteResponse = await handleDelete(request('DELETE', 'file.txt', { If: '(["stale"])' }), deleteBucket);
	assert.equal(deleteResponse.status, 412);
	assert.equal(deleteBucket.objects.has('file.txt'), true);

	let proppatchBucket = createBucket([createObject('file.txt', { bodyText: 'data' })]);
	let proppatchBody =
		'<propertyupdate xmlns="DAV:"><set><prop><displayname>x</displayname></prop></set></propertyupdate>';
	let proppatchResponse = await handleProppatch(
		request('PROPPATCH', 'file.txt', { 'If-Match': '"stale"' }, proppatchBody),
		proppatchBucket,
	);
	assert.equal(proppatchResponse.status, 412);
});

for (const [method, handler, success] of [
	['DELETE', handleDelete, 204],
	['COPY', handleCopy, 204],
	['MOVE', handleMove, 204],
	['PROPPATCH', handleProppatch, 207],
]) {
	const body =
		method === 'PROPPATCH'
			? '<propertyupdate xmlns="DAV:"><set><prop><displayname>x</displayname></prop></set></propertyupdate>'
			: undefined;

	test(`${method} applies If-None-Match to the request URI before any write`, async () => {
		const bucket = createBucket([
			createObject('src', { bodyText: 'original', etag: 'abc' }),
			createObject('dst', { bodyText: 'keep', etag: 'other' }),
		]);
		const send = (value) =>
			handler(
				request(
					method,
					'src',
					{
						'If-None-Match': value,
						...(method === 'COPY' || method === 'MOVE' ? { Destination: '/dst' } : {}),
					},
					body,
				),
				bucket,
			);
		for (const value of ['"abc"', '"other", W/"abc"', '*']) {
			assert.equal((await send(value)).status, 412, value);
		}
		assert.equal((await send('"abc", invalid')).status, 400);
		assert.deepEqual(bucket.operations, { put: [], delete: [] });
		assert.equal((await send('"other"')).status, success);
	});

	test(`${method} honors If-None-Match: * on collections with no marker object`, async () => {
		for (const object of [
			createObject('src/child'),
			createObject('.__sidecar__/src.json', { bodyText: '{"kind":"directory"}' }),
		]) {
			const bucket = createBucket([object]);
			const headers = { 'If-None-Match': '*', Destination: '/dst/' };
			const response = await handler(request(method, 'src/', headers, body), bucket);
			assert.equal(response.status, 412, object.key);
			assert.deepEqual(bucket.operations, { put: [], delete: [] });
			// No entity tag was issued: a literal string must not match a missing JS field.
			headers['If-None-Match'] = '"undefined"';
			const allowed = await handler(request(method, 'src/', headers, body), bucket);
			assert.equal(allowed.status, method === 'COPY' || method === 'MOVE' ? 201 : success, object.key);
		}
	});

	test(`${method} honors If-Match: * on existing collections without an entity tag`, async () => {
		for (const object of [
			createObject('src/child'),
			createObject('.__sidecar__/src.json', { bodyText: '{"kind":"directory"}' }),
		]) {
			const bucket = createBucket([object]);
			const send = (path, match, extra = {}) =>
				handler(request(method, path, { Destination: '/dst/', 'If-Match': match, ...extra }, body), bucket);
			assert.equal((await send('missing/', '*')).status, method === 'PROPPATCH' ? 412 : 404);
			assert.equal((await send('src/', '*, "abc"')).status, 400);
			assert.equal((await send('src/', '"undefined"')).status, 412);
			assert.equal((await send('src/', '*', { 'If-None-Match': '*' })).status, 412);
			assert.deepEqual(bucket.operations, { put: [], delete: [] });
			const response = await send('src/', '*');
			assert.equal(response.status, method === 'COPY' || method === 'MOVE' ? 201 : success, object.key);
			assert.equal(response.headers.has('ETag'), false);
		}
	});
}

test('PROPPATCH checks the same implicit collection with and without a trailing slash', async () => {
	const body = '<propertyupdate xmlns="DAV:"><set><prop><displayname>x</displayname></prop></set></propertyupdate>';
	for (const path of ['src', 'src/']) {
		const bucket = createBucket([createObject('src/child', { bodyText: 'keep' })]);
		const patch = (headers) => handleProppatch(request('PROPPATCH', path, headers, body), bucket);
		assert.equal((await patch({ 'If-None-Match': '*' })).status, 412, path);
		assert.deepEqual(bucket.operations, { put: [], delete: [] });
		assert.equal((await patch({ 'If-Match': '*' })).status, 207, path);
		assert.deepEqual(
			bucket.operations.put.map(({ key }) => key),
			['.__sidecar__/src.json'],
		);
		assert.deepEqual(bucket.operations.delete, []);
		assert.equal(bucket.objects.get('src/child').bodyText, 'keep');
	}
});

test('DELETE cannot silently drop a tagged version condition or accept an incomplete list', async () => {
	for (const value of ['</other> (["stale"])', '</other> (<DAV:no-lock>)', '(["current"]', '(']) {
		const bucket = createBucket([createObject('file', { etag: 'current' }), createObject('other')]);
		const res = await handleDelete(request('DELETE', 'file', { If: value }), bucket);
		assert.equal(res.status, 412, value);
		assert.deepEqual(bucket.operations, { put: [], delete: [] });
	}
});

test('prefixed DAV LOCK XML is parsed by namespace', async () => {
	let bucket = createBucket([createObject('file.txt', { bodyText: 'data' })]);
	let body =
		'<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>';
	let response = await handleLock(request('LOCK', 'file.txt', {}, body), bucket);

	assert.equal(response.status, 201);
});

test('LOCK XML without a namespace remains accepted', async () => {
	let bucket = createBucket([createObject('file.txt', { bodyText: 'data' })]);
	let body =
		'<lockinfo><lockscope><exclusive/></lockscope><locktype><write/></locktype><owner>audit</owner></lockinfo>';
	let response = await handleLock(request('LOCK', 'file.txt', {}, body), bucket);

	assert.equal(response.status, 201);
});

test('LOCK XML with a foreign namespace is rejected', async () => {
	let bucket = createBucket([createObject('file.txt', { bodyText: 'data' })]);
	let body = '<lockinfo xmlns="urn:evil"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>';
	let response = await handleLock(request('LOCK', 'file.txt', {}, body), bucket);

	assert.equal(response.status, 400);
});

test('DAV:no-lock is always false and Not DAV:no-lock does not authorize a write to a locked resource', async () => {
	let proppatchBody =
		'<propertyupdate xmlns="DAV:"><set><prop><displayname>x</displayname></prop></set></propertyupdate>';
	let unlockedBucket = createBucket([createObject('file.txt', { bodyText: 'data' })]);
	let unlockedPositive = await handleProppatch(
		request('PROPPATCH', 'file.txt', { If: '(<DAV:no-lock>)' }, proppatchBody),
		unlockedBucket,
	);
	assert.equal(unlockedPositive.status, 412);

	let unlockedNegative = await handleProppatch(
		request('PROPPATCH', 'file.txt', { If: '(Not <DAV:no-lock>)' }, proppatchBody),
		unlockedBucket,
	);
	assert.equal(unlockedNegative.status, 207);

	let lockBody = '<lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>';
	let lockedBucket = createBucket([createObject('file.txt', { bodyText: 'data' })]);
	let lockResponse = await handleLock(request('LOCK', 'file.txt', { Depth: '0' }, lockBody), lockedBucket);
	assert.equal(lockResponse.status, 201);

	let lockedPositive = await handleProppatch(
		request('PROPPATCH', 'file.txt', { If: '(<DAV:no-lock>)' }, proppatchBody),
		lockedBucket,
	);
	assert.equal(lockedPositive.status, 412);

	let lockedNegative = await handleProppatch(
		request('PROPPATCH', 'file.txt', { If: '(Not <DAV:no-lock>)' }, proppatchBody),
		lockedBucket,
	);
	assert.equal(lockedNegative.status, 423);
});

test('conditional PUT with DAV:no-lock preserves an unlocked file', async () => {
	let bucket = createBucket([createObject('file.txt', { bodyText: 'old' })]);
	let response = await handlePut(request('PUT', 'file.txt', { If: '(<DAV:no-lock>)' }, 'new'), bucket);
	assert.equal(response.status, 412);
	assert.equal(bucket.objects.get('file.txt').bodyText, 'old');
	assert.deepEqual(bucket.operations.put, []);
});

test('legacy dead property values with DAV descendants are ignored', () => {
	let key = getDeadPropertyKey('urn:test', 'legacy');
	let property = (valueXml, namespaceURI = 'urn:test') =>
		JSON.stringify({ namespaceURI, localName: 'legacy', prefix: null, valueXml });
	let safe = property('<child xmlns="urn:test">ok</child>');
	let injected = property('<response xmlns="DAV:">bad</response>');
	let inherited = property('<response>bad</response>', 'DAV:');

	assert.equal(getDeadProperties({ [key]: safe }).length, 1);
	assert.deepEqual(getDeadProperties({ [key]: injected }), []);
	assert.deepEqual(getDeadProperties({ [key]: inherited }), []);
});

test('COPY collection handles a relative Destination when overwriting', async () => {
	let bucket = createBucket([
		createObject('source', { bodyText: '', customMetadata: { resourcetype: '<collection />' } }),
		createObject('source/a.txt', { bodyText: 'a' }),
		createObject('target', { bodyText: '', customMetadata: { resourcetype: '<collection />' } }),
	]);
	let response = await handleCopy(request('COPY', 'source/', { Destination: '../target/', Depth: '0' }), bucket);

	assert.equal(response.status, 204);
});

test('worker fails closed when the mutation guard binding is missing', async () => {
	let env = { bucket: createBucket(), AUTH_USERS: 'auditor:secret' };
	for (let [method, body] of [
		['PUT', 'body'],
		['LOCK', '<D:lockinfo xmlns:D="DAV:" />'],
		['UNLOCK', undefined],
	]) {
		let response = await worker.fetch(
			request(method, 'a.txt', { Authorization: `Basic ${btoa('auditor:secret')}` }, body),
			env,
		);
		assert.equal(response.status, 503);
	}
});

test('XML with excessive nesting is rejected', () => {
	let nested = '<a>'.repeat(70) + '</a>'.repeat(70);
	assert.equal(parsePropfindRequest(`<D:propfind xmlns:D="DAV:">${nested}</D:propfind>`), null);
});

test('rootless XML is rejected without throwing', () => {
	for (let body of ['<!-- comment only -->', '<?xml version="1.0"?>']) {
		assert.equal(parsePropfindRequest(body), null);
		assert.equal(parseProppatchRequest(body), null);
	}
});

test('dead property serialization rejects ill-formed processing instructions', () => {
	let invalid = '<propertyupdate xmlns="DAV:"><set><prop><x xmlns="urn:test"><?xml?></x></prop></set></propertyupdate>';
	assert.equal(parseProppatchRequest(invalid), null);

	let valid =
		'<propertyupdate xmlns="DAV:"><set><prop><x xmlns="urn:test"><?xml-stylesheet href="a"?></x></prop></set></propertyupdate>';
	let parsed = parseProppatchRequest(valid);
	assert.equal(parsed?.operations.length, 1);
	assert.match(parsed.operations[0].property.valueXml, /xml-stylesheet/);
});

test('LOCK owner serialization rejects ill-formed processing instructions', () => {
	let invalid =
		'<lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype><owner><?xml?></owner></lockinfo>';
	assert.equal(parseLockRequest(invalid), null);
});

test('directory PROPPATCH applies set and remove in document order', async () => {
	let propertyKey = getDeadPropertyKey('urn:test', 'label');
	let oldProperty = { namespaceURI: 'urn:test', localName: 'label', prefix: 'x', valueXml: 'old' };
	let bucket = createBucket([
		createObject('.__sidecar__/docs.json', {
			bodyText: serializeDirectorySidecar({ kind: 'directory', props: { [propertyKey]: oldProperty } }),
		}),
	]);
	let body =
		'<propertyupdate xmlns="DAV:" xmlns:x="urn:test"><remove><prop><x:label/></prop></remove><set><prop><x:label>new</x:label></prop></set></propertyupdate>';
	let response = await handleProppatch(request('PROPPATCH', 'docs/', {}, body), bucket);

	assert.equal(response.status, 207);
	let stored = parseDirectorySidecar(bucket.objects.get('.__sidecar__/docs.json').bodyText);
	assert.equal(stored.props?.[propertyKey]?.valueXml, 'new');
});

test('directory sidecar first write uses create-if-absent condition', async () => {
	let bucket = createBucket();
	await updateDirectorySidecar(bucket, '.__sidecar__/docs.json', () => ({ kind: 'directory' }));

	assert.deepEqual(bucket.operations.put[0].options.onlyIf, { etagDoesNotMatch: '*' });
});

test('active content is forced to attachment with sandbox CSP', async () => {
	for (let contentType of ['image/svg+xml', 'text/html']) {
		let bucket = createBucket([
			createObject('active.svg', {
				bodyText: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
				httpMetadata: { contentType, contentDisposition: 'inline' },
			}),
		]);
		let response = await handleGet(request('GET', 'active.svg'), bucket);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('Content-Disposition'), 'attachment');
		assert.match(response.headers.get('Content-Security-Policy') ?? '', /sandbox/);
		assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
	}
});

test('plain text may remain inline', async () => {
	let bucket = createBucket([
		createObject('note.txt', {
			bodyText: 'hello',
			httpMetadata: { contentType: 'text/plain', contentDisposition: 'inline' },
		}),
	]);
	let response = await handleGet(request('GET', 'note.txt'), bucket);
	assert.equal(response.headers.get('Content-Disposition'), 'inline');
});

test('lock mutation guard serializes acquisition and can be released', async () => {
	let bucket = createConditionalBucket();
	let first = await acquireResourceMutationGuard(bucket, 'docs/file.txt');
	assert.ok(first);
	let second = await acquireResourceMutationGuard(bucket, 'docs/file.txt');
	assert.equal(second, null);
	await first.release();
	let third = await acquireResourceMutationGuard(bucket, 'docs/file.txt');
	assert.ok(third);
	await third.release();
});

test('the local R2 guard also stops accepting writes on expiry and release', async (t) => {
	t.mock.timers.enable({ apis: ['Date'] });
	const bucket = createConditionalBucket();
	const first = await acquireResourceMutationGuard(bucket, 'docs/file');
	t.mock.timers.setTime(120_000);
	const second = await acquireResourceMutationGuard(bucket, 'docs/file');
	assert.equal(second.isLost(), false);
	assert.equal(first.isLost(), true);
	await first.release();
	await second.release();
	assert.equal(second.isLost(), true);
});

test('dispatch guards both source and destination for COPY', async () => {
	let bucket = createConditionalBucket();
	let destinationGuard = await acquireResourceMutationGuard(bucket, 'docs/target.txt');
	assert.ok(destinationGuard);
	let response = await dispatchHandler(
		new Request('http://example.com/docs/source.txt', {
			method: 'COPY',
			headers: { Destination: 'http://example.com/docs/target.txt' },
		}),
		bucket,
	);
	assert.equal(response.status, 423);
	await destinationGuard.release();
});

test('guard-aware bucket rejects writes after the lease is lost', async () => {
	let bucket = createConditionalBucket();
	let lost = false;
	let guard = { isLost: () => lost, release: async () => {} };
	let guardedBucket = createGuardAwareBucket(bucket, guard);
	await guardedBucket.put('lost.txt', 'before');
	lost = true;
	assert.throws(() => guardedBucket.put('lost.txt', 'after'), LockMutationGuardLostError);
	assert.throws(() => guardedBucket.delete('lost.txt'), LockMutationGuardLostError);
	assert.ok(await guardedBucket.head('lost.txt'));
});

test('dispatch maps guard capacity to service unavailable', async () => {
	let bucket = createBucket();
	let namespace = {
		idFromName: () => 'guard',
		get: () => ({ fetch: async () => new Response('capacity', { status: 503 }) }),
	};
	let response = await dispatchHandler(
		new Request('http://example.com/docs/file.txt', { method: 'PUT', body: 'payload' }),
		bucket,
		{ sidecarPrefix: '.__sidecar__' },
		namespace,
	);
	assert.equal(response.status, 503);
});

test('mutation guards are sharded by resource path', async () => {
	let bucket = createConditionalBucket();
	let first = await acquireResourceMutationGuard(bucket, 'docs/a.txt');
	assert.ok(first);
	let second = await acquireResourceMutationGuard(bucket, 'docs/b.txt');
	assert.ok(second);
	let siblingParent = await acquireResourceMutationGuard(bucket, 'other/a.txt');
	assert.ok(siblingParent);
	await first.release();
	await second.release();
	await siblingParent.release();

	let parent = await acquireResourceMutationGuard(bucket, 'docs');
	assert.ok(parent);
	let child = await acquireResourceMutationGuard(bucket, 'docs/child.txt');
	assert.equal(child, null);
	await parent.release();
});

const exclusiveLockBody =
	'<lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>';

for (const depth of ['0', 'infinity']) {
	test(`a same-name file cannot hide the Depth: ${depth} lock protecting a collection's children`, async () => {
		const bucket = createBucket([
			createObject('cover', { bodyText: 'file' }),
			createObject('docs/child', { bodyText: 'keep' }),
			createObject('docs/sub/child', { bodyText: 'nested' }),
		]);
		const lock = await handleLock(request('LOCK', 'docs/', { Depth: depth }, exclusiveLockBody), bucket);
		assert.equal(lock.status, 201);
		const headers = { If: `</docs/> (${lock.headers.get('Lock-Token')})` };
		const remove = (path, auth) => handleDelete(request('DELETE', path, auth), bucket);
		assert.equal((await remove('docs/child')).status, 423);
		const copied = await handleCopy(request('COPY', 'cover', { Destination: '/docs', ...headers }), bucket);
		assert.equal(copied.status, 201);
		bucket.operations.put.length = bucket.operations.delete.length = 0;
		assert.equal((await remove('docs/child')).status, 423);
		assert.deepEqual(bucket.operations, { put: [], delete: [] });
		assert.equal((await remove('docs/sub/child')).status, depth === '0' ? 204 : 423);
		assert.equal((await remove('docs/child', headers)).status, 204);
		assert.equal(await (await handleGet(request('GET', 'docs'), bucket)).text(), 'file');
	});
}

test('refresh and UNLOCK through a child keep the hidden directory as the lock root', async () => {
	const bucket = createConditionalBucket([createObject('cover', { bodyText: 'file' }), createObject('docs/child')]);
	const send = (...args) => dispatchHandler(request(...args), bucket);
	const lock = await send('LOCK', 'docs/', {}, exclusiveLockBody);
	const token = lock.headers.get('Lock-Token');
	assert.ok(token);
	assert.equal((await send('COPY', 'cover', { Destination: '/docs', If: `</docs/> (${token})` })).status, 201);
	const file = bucket.objects.get('docs');
	const refresh = await send('LOCK', 'docs/child', { If: `(${token})`, Timeout: 'Second-90' });
	assert.equal(refresh.status, 200);
	assert.match(await refresh.text(), /Second-90.*<lockroot><href>\/docs\/<\/href>/);
	assert.equal((await send('DELETE', 'docs/child')).status, 423);
	assert.equal((await send('UNLOCK', 'docs/child', { 'Lock-Token': token })).status, 204);
	assert.equal((await send('DELETE', 'docs/child')).status, 204);
	assert.equal(bucket.objects.get('docs'), file);
});

test('plain file removal uses bounded existence probes and no extra marker HEADs', async () => {
	for (const method of ['DELETE', 'MOVE']) {
		const bucket = createBucket([createObject('plain')]);
		const { head, list } = bucket;
		const markerHeads = [];
		const limits = [];
		bucket.head = (key) => {
			if (key.startsWith('.__sidecar__/plain/')) markerHeads.push(key);
			return head(key);
		};
		bucket.list = (options) => {
			if (['plain/', '.__sidecar__/plain/'].includes(options.prefix)) limits.push(options.limit);
			return list(options);
		};
		const result = await dispatchHandler(
			request(method, 'plain', method === 'MOVE' ? { Destination: '/out' } : {}),
			bucket,
		);
		assert.equal(result.status, method === 'MOVE' ? 201 : 204);
		assert.deepEqual(markerHeads, []);
		assert.equal(limits.length, 2);
		assert.ok(limits.every((limit) => limit > 0 && limit <= 4));
	}
});

test('file MOVE must still find a pending marker beyond the first page of unrelated keys', async () => {
	const prefix = '.__sidecar__/plain/';
	const bucket = createBucket([
		createObject('plain', { bodyText: 'source' }),
		createObject(`${prefix}!first.json`, { bodyText: '{"kind":"directory"}' }),
		createObject(`${prefix}.move-pending`),
	]);
	const list = bucket.list;
	bucket.list = async (options) => {
		if (options.prefix !== prefix) return list(options);
		if (!options.cursor)
			return { objects: [bucket.objects.get(`${prefix}!first.json`)], truncated: true, cursor: 'rest' };
		return { objects: [bucket.objects.get(`${prefix}.move-pending`)], truncated: false };
	};
	assert.equal((await dispatchHandler(request('MOVE', 'plain', { Destination: '/out' }), bucket)).status, 409);
	assert.equal(bucket.objects.get('plain').bodyText, 'source');
	assert.ok(bucket.objects.has(`${prefix}.move-pending`));
	assert.equal(bucket.objects.has('out'), false);
});

test('locks on a file do not become locks on a same-name collection', async () => {
	const bucket = createConditionalBucket([createObject('docs'), createObject('docs/child')]);
	const send = (...args) => dispatchHandler(request(...args), bucket);
	assert.equal((await send('LOCK', 'docs', { Depth: 'infinity' }, exclusiveLockBody)).status, 201);
	assert.equal((await send('DELETE', 'docs/child')).status, 204);
	assert.equal((await send('DELETE', 'docs')).status, 423);
});

for (const method of ['DELETE', 'MOVE']) {
	test(`file ${method} never reads or authorizes the hidden collection's descendants`, async () => {
		for (const sidecarOnly of [false, true]) {
			const config = { sidecarPrefix: '.private/meta' };
			const prefix = '.private/meta/docs/';
			const bucket = createBucket([
				createObject('docs', { bodyText: 'file' }),
				createObject(`${prefix}sub.json`, { bodyText: '{"kind":"directory"}' }),
				createObject(`${prefix}sub/.move-pending`),
			]);
			const send = (...args) => dispatchHandler(request(...args), bucket, config);
			if (!sidecarOnly) {
				bucket.objects.set('docs/locked', createObject('docs/locked', { customMetadata: { lock_token: 'local' } }));
			}
			let childReads = 0;
			const get = bucket.get;
			bucket.get = (key) => {
				if (key.startsWith(prefix) || key.startsWith('docs/')) childReads++;
				return get(key);
			};
			const result = await send(method, 'docs', method === 'MOVE' ? { Destination: '/out' } : {});
			assert.equal(result.status, method === 'MOVE' ? 201 : 204);
			assert.equal(childReads, 0);
			assert.ok(bucket.objects.has(`${prefix}.file-removed`));
			assert.ok(bucket.objects.has(`${prefix}sub.json`));
			assert.ok(bucket.objects.has(`${prefix}sub/.move-pending`));
			assert.equal(bucket.objects.has('docs'), false);
			if (method === 'MOVE') assert.equal(bucket.objects.get('out').bodyText, 'file');
			if (sidecarOnly) assert.equal((await send('DELETE', 'docs')).status, 409);
			else assert.equal((await send('DELETE', 'docs/')).status, 423);
		}
	});
}

test('recursive DELETE checks the last non-inline lock before deleting any large property sidecars', async () => {
	const prop = { localName: 'label', namespaceURI: 'urn:test', prefix: 'x', valueXml: 'p'.repeat(16384) };
	const lock = {
		token: 'last',
		scope: 'exclusive',
		depth: '0',
		root: '/docs/15',
		timeout: 'Second-3600',
		expiresAt: Date.now() + 3600000,
	};
	const bucket = createBucket(
		Array.from({ length: 16 }, (_, index) => [
			createObject(`docs/${index}`),
			createObject(`.__sidecar__/docs/${index}.json`, {
				bodyText: JSON.stringify({ kind: 'file', props: { label: prop }, locks: index === 15 ? [lock] : [] }),
			}),
		]).flat(),
	);
	const remove = (headers) => dispatchHandler(request('DELETE', 'docs/', headers), bucket);
	assert.equal((await remove()).status, 423);
	assert.deepEqual(bucket.operations.delete, []);
	assert.equal((await remove({ If: '</docs/15> (<urn:uuid:last>)' })).status, 204);
	assert.equal(bucket.operations.delete.length, 32);
});

test('lock scans read a non-inline override of a legacy lock once and MOVE keeps its properties', async () => {
	for (const method of ['DELETE', 'LOCK', 'MOVE']) {
		const prop = { localName: 'label', namespaceURI: 'urn:test', prefix: 'x', valueXml: 'p'.repeat(16384) };
		const key = '.__sidecar__/docs/file.json';
		const bucket = createBucket([
			createObject('docs/file', { customMetadata: { lock_token: 'stale' } }),
			createObject(key, { bodyText: JSON.stringify({ kind: 'file', props: { label: prop } }) }),
		]);
		let reads = 0;
		const get = bucket.get;
		bucket.get = (path) => {
			if (path === key) reads++;
			return get(path);
		};
		const headers = method === 'MOVE' ? { Destination: '/out/' } : {};
		const result = await dispatchHandler(
			request(method, 'docs/', headers, method === 'LOCK' ? exclusiveLockBody : undefined),
			bucket,
		);
		assert.equal(result.status, method === 'DELETE' ? 204 : 201);
		assert.equal(reads, 1, method);
		if (method === 'MOVE')
			assert.deepEqual(JSON.parse(bucket.objects.get('.__sidecar__/out/file.json').bodyText).props.label, prop);
	}
});

test('deep PUT bounds concurrent reads without missing a distant lock or serializing the chain', async () => {
	const path = Array.from({ length: 40 }, (_, index) => `p${index}`).join('/');
	const bucket = createBucket([createObject(path)]);
	const send = (...args) => dispatchHandler(request(...args), bucket);
	const parent = await send('LOCK', 'p0/', { Depth: 'infinity' }, exclusiveLockBody);
	assert.equal(parent.status, 201);
	let pending = 0;
	let peak = 0;
	for (const method of ['head', 'get']) {
		const read = bucket[method];
		bucket[method] = async (key) => {
			peak = Math.max(peak, ++pending);
			await new Promise((resolve) => setImmediate(resolve));
			pending--;
			return read(key);
		};
	}
	assert.equal((await send('PUT', path, {}, 'x')).status, 423);
	assert.equal((await send('PUT', path, { If: `</p0/> (${parent.headers.get('Lock-Token')})` }, 'x')).status, 204);
	assert.ok(peak > 2 && peak <= 6, `peak outstanding R2 reads: ${peak}`);
});

test('a depth-zero collection lock protects direct membership but not existing file contents', async () => {
	const bucket = createConditionalBucket([createObject('docs/old'), createObject('docs/sub/old')]);
	const send = (...args) => dispatchHandler(request(...args), bucket);
	const parent = await send('LOCK', 'docs/', { Depth: '0' }, exclusiveLockBody);
	assert.equal(parent.status, 201);
	assert.equal((await send('PUT', 'docs/old', {}, 'updated')).status, 204);
	assert.equal((await send('PUT', 'docs/sub/new', {}, 'allowed')).status, 201);
	assert.equal((await send('PUT', 'docs/new', {}, 'blocked')).status, 423);
	assert.equal(bucket.objects.has('docs/new'), false);
	const headers = { If: `</docs/> (${parent.headers.get('Lock-Token')})` };
	assert.equal((await send('PUT', 'docs/new', headers, 'allowed')).status, 201);
});

for (const [method, path, destination, status] of [
	['MKCOL', 'docs/new/', null, 201],
	['LOCK', 'docs/new', null, 201],
	['DELETE', 'docs/old', null, 204],
	['MOVE', 'docs/old', '/out', 201],
	['MOVE', 'src', '/docs/new', 201],
	['COPY', 'src', '/docs/new', 201],
	['COPY', 'src', '/docs/old', 204],
]) {
	test(`depth-zero membership: ${method} ${path}${destination ? ` to ${destination}` : ''} requires the parent token`, async () => {
		const bucket = createConditionalBucket([createObject('docs/old'), createObject('src')]);
		const parent = await dispatchHandler(request('LOCK', 'docs/', { Depth: '0' }, exclusiveLockBody), bucket);
		assert.equal(parent.status, 201);
		const send = (headers) =>
			dispatchHandler(
				request(
					method,
					path,
					{
						...(destination && { Destination: destination }),
						...headers,
					},
					method === 'LOCK' ? exclusiveLockBody : undefined,
				),
				bucket,
			);
		const resources = () =>
			[...bucket.objects].filter(([key]) => !key.startsWith('.__sidecar__/.lock-mutation-guards/'));
		const before = resources();
		assert.equal((await send({})).status, 423);
		assert.deepEqual(resources(), before);
		assert.equal((await send({ If: `</docs/> (${parent.headers.get('Lock-Token')})` })).status, status);
	});
}

test('LOCK refresh revalidates the ancestor token after acquiring the guard', async () => {
	const bucket = createConditionalBucket([createObject('docs/a')]);
	const lock = await dispatchHandler(request('LOCK', 'docs/', {}, exclusiveLockBody), bucket);
	const key = '.__sidecar__/docs.json';
	const namespace = {
		idFromName: () => 'global',
		get: () => ({
			async fetch(url) {
				if (url.endsWith('/acquire')) {
					await bucket.put(key, serializeDirectorySidecar({ kind: 'directory' }));
					return Response.json({ token: crypto.randomUUID() });
				}
				return new Response(null, { status: 204 });
			},
		}),
	};
	const refresh = await dispatchHandler(
		request('LOCK', 'docs/a', { If: `(${lock.headers.get('Lock-Token')})` }),
		bucket,
		undefined,
		namespace,
	);
	assert.equal(refresh.status, 412);
	assert.equal(refresh.headers.has('Lock-Token'), false);
	assert.equal(parseDirectorySidecar(bucket.objects.get(key).bodyText).locks, undefined);
});

test('LOCK refresh cannot report success when an external update removes the token before CAS', async () => {
	const bucket = createConditionalBucket([createObject('docs/a')]);
	const lock = await dispatchHandler(request('LOCK', 'docs/', {}, exclusiveLockBody), bucket);
	assert.equal(lock.status, 201);
	const key = '.__sidecar__/docs.json';
	const put = bucket.put;
	let conflicts = 0;
	bucket.put = async (path, body, options) => {
		if (path === key && conflicts === 0) {
			assert.ok(options.onlyIf.etagMatches);
			await put(key, serializeDirectorySidecar({ kind: 'directory' }));
			conflicts++;
		}
		return put(path, body, options);
	};
	const refresh = await dispatchHandler(
		request('LOCK', 'docs/a', { If: `(${lock.headers.get('Lock-Token')})` }),
		bucket,
	);
	assert.equal(conflicts, 1);
	assert.equal(refresh.status, 412);
	assert.equal(refresh.headers.has('Lock-Token'), false);
	assert.equal(parseDirectorySidecar(bucket.objects.get(key).bodyText).locks, undefined);
});

test('a refresh through one child excludes UNLOCK through a sibling at the actual lock root', async () => {
	const bucket = createConditionalBucket([createObject('docs/a'), createObject('docs/b')]);
	const lock = await dispatchHandler(request('LOCK', 'docs/', {}, exclusiveLockBody), bucket);
	const token = lock.headers.get('Lock-Token');
	assert.ok(token);
	const unlock = () => dispatchHandler(request('UNLOCK', 'docs/b', { 'Lock-Token': token }), bucket);
	const put = bucket.put;
	let competing;
	bucket.put = async (path, body, options) => {
		if (path === '.__sidecar__/docs.json' && !competing) {
			competing = unlock();
			await competing;
		}
		return put(path, body, options);
	};
	const refresh = await dispatchHandler(request('LOCK', 'docs/a', { If: `(${token})`, Timeout: 'Second-300' }), bucket);
	assert.equal((await competing).status, 423);
	assert.equal(refresh.status, 200);
	assert.match(await refresh.text(), /Second-300/);
	assert.equal((await unlock()).status, 204);
});

test('refresh cannot widen a depth-zero parent lock over a separately locked child', async () => {
	const bucket = createConditionalBucket([createObject('docs/a')]);
	const lock = (path) => dispatchHandler(request('LOCK', path, { Depth: '0' }, exclusiveLockBody), bucket);
	const parent = await lock('docs/');
	const child = await lock('docs/a');
	assert.equal(parent.status, 201);
	assert.equal(child.status, 201);
	const refresh = await dispatchHandler(
		request('LOCK', 'docs/', { If: `(${parent.headers.get('Lock-Token')})`, Depth: 'infinity', Timeout: 'Second-90' }),
		bucket,
	);
	assert.equal(refresh.status, 200);
	assert.equal(refresh.headers.get('Lock-Token'), parent.headers.get('Lock-Token'));
	assert.match(await refresh.text(), /<depth>0<\/depth>.*Second-90/);
	const unlock = await dispatchHandler(
		request('UNLOCK', 'docs/a', { 'Lock-Token': child.headers.get('Lock-Token') }),
		bucket,
	);
	assert.equal(unlock.status, 204);
});

for (const descendant of ['docs/a', '.__sidecar__/docs/sub.json']) {
	test(`LOCK without trailing slash does not shadow an implicit collection backed by ${descendant}`, async () => {
		const bodyText = descendant === 'docs/a' ? 'data' : serializeDirectorySidecar({ kind: 'directory' });
		const bucket = createConditionalBucket([createObject(descendant, { bodyText })]);
		const lock = await dispatchHandler(request('LOCK', 'docs', {}, exclusiveLockBody), bucket);
		assert.equal(lock.status, 201);
		assert.equal(bucket.objects.has('docs'), false);
		assert.equal(lock.headers.get('Location'), '/docs/');
		const root = parseDirectorySidecar(bucket.objects.get('.__sidecar__/docs.json').bodyText);
		assert.equal(root.locks[0].depth, 'infinity');
		assert.equal(root.locks[0].root, '/docs/');
		assert.equal(bucket.objects.get(descendant).bodyText, bodyText);
	});
}

test('LOCK placeholder creation cannot overwrite a concurrent file', async () => {
	const bucket = createConditionalBucket();
	const put = bucket.put;
	bucket.put = async (key, body, options) => {
		if (key === 'file') await put('file', 'concurrent data');
		return put(key, body, options);
	};
	const lock = await dispatchHandler(request('LOCK', 'file', {}, exclusiveLockBody), bucket);
	assert.equal(lock.status, 409);
	assert.equal(bucket.objects.get('file').bodyText, 'concurrent data');
	assert.equal(bucket.objects.has('.__sidecar__/file.json'), false);
});

for (const firstPath of ['docs/file', 'docs/']) {
	test(`overlapping shared locks acquired first on ${firstPath} can be managed independently`, async () => {
		const bucket = createConditionalBucket([createObject('docs/file')]);
		const send = (...args) => dispatchHandler(request(...args), bucket);
		const shared = exclusiveLockBody.replace('exclusive', 'shared');
		const tokens = new Map();
		for (const path of [firstPath, firstPath === 'docs/' ? 'docs/file' : 'docs/']) {
			const lock = await send('LOCK', path, {}, shared);
			assert.equal(lock.status, 201);
			tokens.set(path, lock.headers.get('Lock-Token'));
		}
		const child = tokens.get('docs/file');
		const parent = tokens.get('docs/');
		const refresh = (token) => send('LOCK', 'docs/file', { If: `(${token})`, Timeout: 'Second-90' });
		const unlock = (token) => send('UNLOCK', 'docs/file', { 'Lock-Token': token });
		for (const token of [child, parent]) {
			const res = await refresh(token);
			assert.equal(res.status, 200);
			assert.equal(res.headers.get('Lock-Token'), token);
			assert.match(await res.text(), /Second-90/);
			assert.equal((await send('PUT', 'docs/file', { If: `(${token})` }, 'allowed')).status, 204);
		}
		assert.equal((await send('DELETE', 'docs/file', { If: `(${child})` })).status, 423);
		assert.equal((await unlock(child)).status, 204);
		assert.equal((await send('PUT', 'docs/file', {}, 'blocked')).status, 423);
		assert.equal((await refresh(parent)).status, 200);
		assert.equal((await unlock(parent)).status, 204);
		assert.equal((await send('PUT', 'docs/file', {}, 'allowed')).status, 204);
	});
}

test('recursive DELETE accepts an inherited shared token for a separately shared child, like direct DELETE', async () => {
	for (const path of ['docs/file', 'docs/']) {
		const bucket = createBucket([createObject('docs/file')]);
		const send = (...args) => dispatchHandler(request(...args), bucket);
		const shared = exclusiveLockBody.replace('exclusive', 'shared');
		const parent = await send('LOCK', 'docs/', {}, shared);
		const child = await send('LOCK', 'docs/file', {}, shared);
		assert.equal(parent.status, 201);
		assert.equal(child.status, 201);
		const token = parent.headers.get('Lock-Token');
		const result = await send('DELETE', path, { If: `</docs/> (${token}) </docs/file> (${token})` });
		assert.equal(result.status, 204, path);
		assert.equal(bucket.objects.has('docs/file'), false);
	}
});

test('recursive DELETE keeps membership, child URI and ETag checks when combining inherited and legacy locks', async () => {
	for (const depth of ['0', 'infinity']) {
		const file = createObject('docs/sub/file', {
			etag: 'current',
			customMetadata: { lock_token: 'local', lock_scope: 'shared' },
		});
		const bucket = createBucket([file]);
		const send = (...args) => dispatchHandler(request(...args), bucket);
		const parent = await send('LOCK', 'docs/sub/', { Depth: depth }, exclusiveLockBody.replace('exclusive', 'shared'));
		assert.equal(parent.status, 201);
		const token = parent.headers.get('Lock-Token');
		const membership = `</docs/sub/> (${token})`;
		const remove = (value) => handleDelete(request('DELETE', 'docs/', { If: value }), bucket);
		bucket.operations.put.length = 0;
		assert.equal((await remove('</docs/sub/file> (<urn:uuid:local>)')).status, 423);
		assert.equal((await remove(`${membership} </other> (<urn:uuid:local>)`)).status, 423);
		assert.equal((await remove(`${membership} </docs/sub/file> (${token} ["stale"])`)).status, 412);
		if (depth === '0') assert.equal((await remove(`${membership} </docs/sub/file> (${token})`)).status, 423);
		assert.deepEqual(bucket.operations, { put: [], delete: [] });
		const allowed = depth === '0' ? '<urn:uuid:local>' : token;
		assert.equal((await remove(`${membership} </docs/sub/file> (${allowed} ["current"])`)).status, 204);
	}
});

test('MOVE authorizes nested shared locks with the inherited token but carries only the local locks', async () => {
	const bucket = createBucket([createObject('from/src/a/b/file'), createObject('to/keep')]);
	const lock = (path, scope) =>
		handleLock(request('LOCK', path, {}, exclusiveLockBody.replace('exclusive', scope)), bucket);
	const parent = await lock('from/', 'shared');
	const source = await lock('from/src/a/b/file', 'shared');
	const target = await lock('to/', 'exclusive');
	const inherited = parent.headers.get('Lock-Token');
	const conditions = `</from/src/> (${inherited}) </from/src/a/b/file> (${inherited})`;
	const move = (Destination, value) => handleMove(request('MOVE', 'from/src/', { Destination, If: value }), bucket);
	bucket.operations.put.length = 0;
	assert.equal((await move('/to/moved/', `${conditions} </to/> (${target.headers.get('Lock-Token')})`)).status, 423);
	assert.deepEqual(bucket.operations, { put: [], delete: [] });
	assert.equal((await move('/out/', conditions)).status, 201);
	const moved = JSON.parse(bucket.objects.get('.__sidecar__/out/a/b/file.json').bodyText);
	assert.deepEqual(
		moved.locks.map((entry) => `<urn:uuid:${entry.token}>`),
		[source.headers.get('Lock-Token')],
	);
	assert.equal(moved.locks[0].root, '/out/a/b/file');
});

test('infinite LOCK skips raw private keys, but checks user locks in both legacy metadata and sidecars', async () => {
	const config = { sidecarPrefix: '.private/meta' };
	const locked = { customMetadata: { lock_token: 'user' } };
	const rootLock = (bucket) =>
		dispatchHandler(request('LOCK', '', { Depth: 'infinity' }, exclusiveLockBody), bucket, config);
	const user = createBucket([createObject('docs/file')]);
	assert.equal((await dispatchHandler(request('LOCK', 'docs/file', {}, exclusiveLockBody), user, config)).status, 201);
	const bodyText = user.objects.get('.private/meta/docs/file.json').bodyText;
	const bucket = createBucket([
		createObject('.private/meta', locked),
		createObject('.private/meta/orphan', locked),
		createObject('.private/meta/.private/meta/hidden.json', { bodyText }),
	]);
	assert.equal((await rootLock(bucket)).status, 201);
	assert.equal((await rootLock(createBucket([createObject('.private/real', locked)]))).status, 423);
	assert.equal((await rootLock(user)).status, 423);
});

test('an inherited exclusive lock cannot be overlapped even with its valid token', async () => {
	const bucket = createConditionalBucket([createObject('docs/file')]);
	const parent = await dispatchHandler(request('LOCK', 'docs/', {}, exclusiveLockBody), bucket);
	assert.equal(parent.status, 201);
	for (const scope of ['exclusive', 'shared']) {
		const body = exclusiveLockBody.replace('exclusive', scope);
		const child = await dispatchHandler(
			request('LOCK', 'docs/file', { If: `(${parent.headers.get('Lock-Token')})` }, body),
			bucket,
		);
		assert.equal(child.status, 423);
		assert.equal(bucket.objects.has('.__sidecar__/docs/file.json'), false);
	}
});

test('refresh takes its token only from a matching If alternative', async () => {
	const bucket = createConditionalBucket([createObject('file')]);
	const send = (headers, body) => dispatchHandler(request('LOCK', 'file', headers, body), bucket);
	const shared = exclusiveLockBody.replace('exclusive', 'shared');
	const first = await send({}, shared);
	const second = await send({}, shared);
	const refresh = await send({
		If: `(${first.headers.get('Lock-Token')} <urn:uuid:missing>) (${second.headers.get('Lock-Token')})`,
	});
	assert.equal(refresh.status, 200);
	assert.equal(refresh.headers.get('Lock-Token'), second.headers.get('Lock-Token'));
});

test('UNLOCK removes the specified shared token even when If contains another valid token', async () => {
	const bucket = createConditionalBucket([createObject('file')]);
	const body = exclusiveLockBody.replace('exclusive', 'shared');
	const lock = () => dispatchHandler(request('LOCK', 'file', {}, body), bucket);
	const first = await lock();
	const second = await lock();
	assert.equal(first.status, 201);
	assert.equal(second.status, 201);
	const unlock = await dispatchHandler(
		request('UNLOCK', 'file', {
			'Lock-Token': second.headers.get('Lock-Token'),
			If: `(${first.headers.get('Lock-Token')})`,
		}),
		bucket,
	);
	assert.equal(unlock.status, 204);
	const remaining = await dispatchHandler(
		request('LOCK', 'file', { If: `(${first.headers.get('Lock-Token')})` }),
		bucket,
	);
	assert.equal(remaining.status, 200);
	assert.doesNotMatch(await remaining.text(), /<\/activelock>\s*<activelock>/);
});

test('MOVE rejects overlapping exclusive locks before writing even when both tokens are valid', async () => {
	const bucket = createBucket([createObject('src', { bodyText: 'original' }), createObject('parent/child')]);
	const lock = (path) => handleLock(request('LOCK', path, {}, exclusiveLockBody), bucket);
	const source = await lock('src');
	const parent = await lock('parent/');
	assert.equal(source.status, 201);
	assert.equal(parent.status, 201);
	const headers = {
		Destination: '/parent/moved',
		If: `</src> (${source.headers.get('Lock-Token')}) </parent/> (${parent.headers.get('Lock-Token')})`,
	};
	const before = structuredClone(bucket.objects);
	bucket.operations.put.length = bucket.operations.delete.length = 0;
	assert.equal((await handleMove(request('MOVE', 'src', headers), bucket)).status, 423);
	assert.deepEqual(bucket.operations, { put: [], delete: [] });
	assert.deepEqual(bucket.objects, before);
});

for (const [format, scope, parentScope, status] of [
	['sidecar', 'exclusive', 'shared', 423],
	['legacy', 'exclusive', 'shared', 423],
	['sidecar', 'shared', 'exclusive', 423],
	['sidecar', 'shared', 'shared', 204],
]) {
	test(`MOVE checks ${scope} ${format} descendant lock against ${parentScope} destination ancestor`, async () => {
		const child = {
			token: crypto.randomUUID(),
			scope,
			depth: '0',
			root: '/src/sub/file',
			timeout: 'Second-3600',
			expiresAt: Date.now() + 3600000,
		};
		const bucket = createBucket([
			createObject('src/sub/file', {
				bodyText: 'original',
				customMetadata: format === 'legacy' ? { lock_records: JSON.stringify([child]) } : {},
			}),
			createObject('parent/sub/dst/old', { bodyText: 'keep' }),
		]);
		if (format === 'sidecar') {
			await bucket.put('.__sidecar__/src/sub/file.json', JSON.stringify({ kind: 'file', locks: [child] }));
		}
		const parent = await handleLock(
			request('LOCK', 'parent/', {}, exclusiveLockBody.replace('exclusive', parentScope)),
			bucket,
		);
		assert.equal(parent.status, 201);
		const headers = {
			Destination: '/parent/sub/dst/',
			If: `</src/sub/file> (<urn:uuid:${child.token}>) </parent/> (${parent.headers.get('Lock-Token')})`,
		};
		const before = structuredClone(bucket.objects);
		bucket.operations.put.length = bucket.operations.delete.length = 0;
		assert.equal((await handleMove(request('MOVE', 'src/', headers), bucket)).status, status);
		if (status === 423) {
			assert.deepEqual(bucket.operations, { put: [], delete: [] });
			assert.deepEqual(bucket.objects, before);
		} else {
			assert.equal(bucket.objects.get('parent/sub/dst/sub/file').bodyText, 'original');
			assert.equal(bucket.objects.has('parent/sub/dst/old'), false);
			const moved = JSON.parse(bucket.objects.get('.__sidecar__/parent/sub/dst/sub/file.json').bodyText);
			assert.deepEqual(moved.locks, [{ ...child, root: '/parent/sub/dst/sub/file' }]);
		}
	});
}

test('MOVE only carries local locks and COPY never carries locks into a locked destination', async () => {
	for (const [method, root, depth] of [
		['MOVE', 'from/file', '0'],
		['MOVE', 'from/', 'infinity'],
		['COPY', 'from/file', 'infinity'],
	]) {
		const bucket = createConditionalBucket([
			createObject('from/file', { bodyText: 'original' }),
			createObject('to/keep'),
		]);
		const send = (...args) => dispatchHandler(request(...args), bucket);
		const src = await send('LOCK', root, {}, exclusiveLockBody);
		const dst = await send('LOCK', 'to/', { Depth: depth }, exclusiveLockBody);
		assert.equal(src.status, 201);
		assert.equal(dst.status, 201);
		const response = await send(method, 'from/file', {
			Destination: '/to/file',
			If: `</${root}> (${src.headers.get('Lock-Token')}) </to/> (${dst.headers.get('Lock-Token')})`,
		});
		assert.equal(response.status, 201);
		assert.equal(await (await send('GET', 'to/file')).text(), 'original');
		assert.equal(bucket.objects.has('from/file'), method === 'COPY');
		const token = depth === '0' ? src.headers.get('Lock-Token') : dst.headers.get('Lock-Token');
		assert.equal((await send('PUT', 'to/file', {}, 'denied')).status, 423);
		assert.equal((await send('PUT', 'to/file', { If: `(${token})` }, 'allowed')).status, 204);
	}
});

test('concurrent file LOCK requests produce one success', async () => {
	let bucket = createConditionalBucket([createObject('file.txt', { bodyText: 'payload' })]);
	let lockBody =
		'<lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype><owner>audit</owner></lockinfo>';
	let makeRequest = () =>
		new Request('http://example.com/file.txt', {
			method: 'LOCK',
			headers: { Depth: '0', Timeout: 'Second-60', 'Content-Type': 'application/xml' },
			body: lockBody,
		});
	let responses = await Promise.all([handleLock(makeRequest(), bucket), handleLock(makeRequest(), bucket)]);
	assert.deepEqual(responses.map((response) => response.status).sort(), [201, 423]);
});

for (const [method, handler] of [
	['COPY', handleCopy],
	['MOVE', handleMove],
]) {
	test(`${method} refuses to convert a nonempty legacy marker before writing any target`, async () => {
		for (const key of ['src', 'src/nested']) {
			const marker = createObject(key, { bodyText: 'unique', customMetadata: { resourcetype: '<collection />' } });
			const bucket = createBucket([
				marker,
				createObject(`.__sidecar__/${key}.json`, { bodyText: '{"kind":"directory"}' }),
				createObject('src/a', { bodyText: 'new' }),
				createObject('dst/a', { bodyText: 'keep' }),
			]);
			const response = await handler(request(method, 'src/', { Destination: '/dst/' }), bucket);
			assert.equal(response.status, 409, key);
			assert.deepEqual(bucket.operations, { put: [], delete: [] });
			assert.equal(bucket.objects.get(key)?.bodyText, 'unique');
			assert.equal(bucket.objects.get('dst/a')?.bodyText, 'keep');
		}
	});

	test(`${method} checks tagged source and destination separately with alternatives per resource`, async () => {
		for (const collection of [false, true]) {
			const source = createObject('src', {
				etag: 'a',
				bodyText: collection ? '' : 'new',
				customMetadata: collection ? { resourcetype: '<collection />' } : {},
			});
			const target = createObject('dst', {
				etag: 'b',
				bodyText: collection ? '' : 'keep',
				customMetadata: collection ? { resourcetype: '<collection />' } : {},
			});
			const bucket = createBucket([source, target]);
			const run = (value) =>
				handler(
					request(method, collection ? 'src/' : 'src', {
						Destination: collection ? '/dst/' : '/dst',
						If: value,
					}),
					bucket,
				);
			assert.equal((await run('</src> (["a"]) <http://example.com/dst> (["old"])')).status, 412);
			assert.equal((await run('</dst> (["b"]) </src> (["old"])')).status, 412);
			assert.deepEqual(bucket.operations, { put: [], delete: [] });
			assert.equal((await run('</src> (["a"]) </dst> (["old"]) (["b"])')).status, 204);
		}
	});

	test(`${method} applies If-Match precedence only to the source, not the destination date`, async () => {
		for (const kind of ['file', 'marker', 'virtual']) {
			const collection = kind !== 'file';
			const source = createObject(
				'src',
				collection ? { customMetadata: { resourcetype: '<collection />' } } : { bodyText: 'new' },
			);
			const target = createObject(kind === 'virtual' ? '.__sidecar__/dst.json' : 'dst', {
				bodyText: kind === 'virtual' ? '{"kind":"directory"}' : kind === 'marker' ? '' : 'keep',
				customMetadata: kind === 'marker' ? { resourcetype: '<collection />' } : {},
				uploaded: new Date('2024-01-01T00:00:01Z'),
			});
			const bucket = createBucket([source, target]);
			const run = () =>
				handler(
					request(method, collection ? 'src/' : 'src', {
						Destination: collection ? '/dst/' : '/dst',
						'If-Match': `"${source.etag}"`,
						'If-Unmodified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT',
					}),
					bucket,
				);
			assert.equal((await run()).status, 412, kind);
			assert.deepEqual(bucket.operations, { put: [], delete: [] });
			source.uploaded = new Date('2024-01-01T00:00:02Z');
			target.uploaded = new Date('2024-01-01T00:00:00.999Z');
			assert.equal((await run()).status, 204, kind);
		}
	});
}

for (const method of ['COPY', 'MOVE']) {
	for (const collection of [false, true]) {
		test(`${method} binds untagged If to the source when overwriting a ${collection ? 'collection' : 'file'}`, async () => {
			const src = collection ? 'src/' : 'src';
			const dst = collection ? 'dst/' : 'dst';
			const key = collection ? 'item' : '';
			const bucket = createConditionalBucket([
				createObject(src + key, { bodyText: 'new' }),
				createObject(dst + key, { bodyText: 'old' }),
			]);
			const send = (...args) => dispatchHandler(request(...args), bucket);
			const lock = await send('LOCK', src, {}, exclusiveLockBody);
			assert.equal(lock.status, 201);
			const run = (value) => send(method, src, { Destination: `/${dst}`, If: value });
			assert.equal((await run('(<urn:uuid:unknown-source>)')).status, method === 'MOVE' ? 423 : 412);
			assert.equal(bucket.objects.get(dst + key).bodyText, 'old');
			assert.equal((await run(`(${lock.headers.get('Lock-Token')})`)).status, 204);
			assert.equal(bucket.objects.get(dst + key).bodyText, 'new');
			assert.equal(bucket.objects.has(src + key), method === 'COPY');
		});
	}

	test(`${method} does not use a destination token submitted for the source`, async () => {
		const bucket = createConditionalBucket([createObject('src'), createObject('dst', { bodyText: 'keep' })]);
		const send = (...args) => dispatchHandler(request(...args), bucket);
		const lock = await send('LOCK', 'dst', {}, exclusiveLockBody);
		const token = lock.headers.get('Lock-Token');
		const run = (value) => send(method, 'src', { Destination: '/dst', If: value });
		assert.equal((await run(`(${token})`)).status, 412);
		assert.equal((await run(`</other> (${token})`)).status, 423);
		assert.equal(bucket.objects.get('dst').bodyText, 'keep');
		assert.equal((await run(`</dst> (${token})`)).status, 204);
	});

	test(`${method} preserves the target when its only tagged descendant condition is stale`, async () => {
		const bucket = createConditionalBucket([createObject('src/item'), createObject('dst/old', { bodyText: 'keep' })]);
		const res = await dispatchHandler(
			request(method, 'src/', { Destination: '/dst/', If: '</dst/old> (["stale"])' }),
			bucket,
		);
		assert.equal(res.status, 412);
		assert.equal(bucket.objects.get('dst/old').bodyText, 'keep');
		assert.equal(bucket.objects.has('src/item'), true);
	});

	test(`${method} requires explicit tags for locked destinations and their descendants`, async () => {
		const bucket = createConditionalBucket([createObject('src/item'), createObject('dst/old', { bodyText: 'keep' })]);
		const send = (...args) => dispatchHandler(request(...args), bucket);
		const lock = await send('LOCK', 'dst/old', {}, exclusiveLockBody);
		assert.equal(lock.status, 201);
		const token = lock.headers.get('Lock-Token');
		const run = (value) => send(method, 'src/', { Destination: '/dst/', If: value });
		assert.equal((await run(`</other> (${token})`)).status, 423);
		assert.equal(bucket.objects.get('dst/old').bodyText, 'keep');
		assert.equal((await run(`</dst/old> (${token})`)).status, 204);
		assert.equal(bucket.objects.has('dst/old'), false);
	});
}

test('COPY evaluates If conditions against the source when overwriting', async () => {
	let source = createObject('source.txt', { bodyText: 'source' });
	let destination = createObject('target.txt', { bodyText: 'target' });
	let bucket = createBucket([source, destination]);
	let etag = source.httpEtag ?? `"${source.etag}"`;
	let response = await handleCopy(
		request('COPY', 'source.txt', {
			Destination: 'http://example.com/target.txt',
			If: `([${etag}])`,
		}),
		bucket,
	);
	assert.equal(response.status, 204);
});

test('COPY collection evaluates If conditions against the source when overwriting', async () => {
	let source = createObject('source', {
		bodyText: '',
		customMetadata: { resourcetype: '<collection />' },
	});
	let destination = createObject('target', {
		bodyText: '',
		customMetadata: { resourcetype: '<collection />' },
	});
	let bucket = createBucket([source, destination]);
	let etag = source.httpEtag ?? `"${source.etag}"`;
	let response = await handleCopy(
		request('COPY', 'source/', {
			Destination: 'http://example.com/target/',
			Depth: '0',
			If: `([${etag}])`,
		}),
		bucket,
	);
	assert.equal(response.status, 204);
});

test('MOVE evaluates If conditions against the source when overwriting', async () => {
	let source = createObject('source.txt', { bodyText: 'source' });
	let destination = createObject('target.txt', { bodyText: 'target' });
	let bucket = createBucket([source, destination]);
	let etag = source.httpEtag ?? `"${source.etag}"`;
	let response = await handleMove(
		request('MOVE', 'source.txt', {
			Destination: 'http://example.com/target.txt',
			If: `([${etag}])`,
		}),
		bucket,
	);
	assert.equal(response.status, 204);
});

test('OPTIONS returns 200 so strict WebDAV clients can proceed', async () => {
	let response = await worker.fetch(request('OPTIONS', 'Bettbox/', { Origin: 'https://example.com' }), {
		bucket: createBucket(),
		AUTH_USERS: 'auditor:secret',
	});

	assert.equal(response.status, 200);
	assert.equal(response.headers.get('Content-Length'), '0');
	assert.equal(response.headers.get('DAV'), '1, 2');
	assert.match(response.headers.get('Allow') ?? '', /MKCOL/);
	assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://example.com');
	let allowed = response.headers.get('Access-Control-Allow-Headers').toLowerCase().split(/,\s*/);
	for (let name of ['if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'if-range']) {
		assert.ok(allowed.includes(name), name);
	}
	assert.match(response.headers.get('Access-Control-Expose-Headers'), /\baccept-ranges\b/i);
});

test('PUT rejects unknown length streams without buffering or swallowing unrelated errors', async () => {
	let bucket = createBucket();
	let stream = () =>
		new ReadableStream({
			start(controller) {
				controller.close();
			},
		});
	let upload = (headers) =>
		handlePut(
			new Request('http://example.com/file.bin', { method: 'PUT', headers, body: stream(), duplex: 'half' }),
			bucket,
		);
	let response = await upload({ 'Transfer-Encoding': 'chunked' });
	assert.equal(response.status, 411);
	assert.equal(bucket.operations.put.length, 0);
	assert.equal((await handlePut(request('PUT', 'empty'), bucket)).status, 201);
	bucket.put = async () => {
		throw new TypeError(
			'Provided readable stream must have a known length (request/response body or readable half of FixedLengthStream)',
		);
	};
	assert.equal((await upload({})).status, 411);
	bucket.put = async () => {
		throw new TypeError('unrelated storage error');
	};
	await assert.rejects(upload({}), /unrelated storage error/);
});

test('custom namespaces can use getetag without overriding or unlocking DAV:getetag', async () => {
	let bucket = createBucket([createObject('file.bin', { etag: 'abc' })]);
	let update =
		'<propertyupdate xmlns="DAV:" xmlns:x="urn:custom"><set><prop><x:getetag>mine</x:getetag></prop></set></propertyupdate>';
	let response = await handleProppatch(request('PROPPATCH', 'file.bin', {}, update), bucket);
	assert.match(await response.text(), /200 OK/);
	let query = '<propfind xmlns="DAV:" xmlns:y="urn:custom"><prop><getetag/><y:getetag/></prop></propfind>';
	let xml = await (await handlePropfind(request('PROPFIND', 'file.bin', { Depth: '0' }, query), bucket)).text();
	assert.match(xml, /<getetag>&quot;abc&quot;<\/getetag>/);
	assert.match(xml, /<x:getetag xmlns:x="urn:custom">mine<\/x:getetag>/);
	let denied = await handleProppatch(
		request('PROPPATCH', 'file.bin', {}, update.replaceAll('x:getetag', 'getetag')),
		bucket,
	);
	assert.match(await denied.text(), /403 Forbidden/);
});

test('PROPFIND uses one stored DAV:displayname in every mode and restores the file name on removal', async () => {
	let file = 'file.bin';
	let bucket = createBucket([createObject(file, { httpMetadata: { contentType: 'application/octet-stream' } })]);
	let patch = async (operation) => {
		let body = `<propertyupdate xmlns="DAV:">${operation}</propertyupdate>`;
		let response = await handleProppatch(request('PROPPATCH', file, {}, body), bucket);
		assert.match(await response.text(), /200 OK/);
	};
	let read = async (query) => {
		let body = `<propfind xmlns="DAV:">${query}</propfind>`;
		let response = await handlePropfind(request('PROPFIND', file, { Depth: '0' }, body), bucket);
		return response.text();
	};
	await patch(
		'<set><prop><displayname>A &amp; B</displayname><getcontenttype>text/plain</getcontenttype></prop></set>',
	);
	for (let query of ['<prop><displayname/><getcontenttype/></prop>', '<allprop/>', '<propname/>']) {
		let xml = await read(query);
		assert.equal(xml.match(/<displayname\b/g)?.length, 1);
		assert.equal(xml.match(/<getcontenttype\b/g)?.length, 1);
		assert.doesNotMatch(xml, /application\/octet-stream|>file\.bin</);
		if (query === '<propname/>') assert.doesNotMatch(xml, /A &amp; B|text\/plain/);
		else {
			assert.match(xml, />A &amp; B<\/displayname>/);
			assert.match(xml, />text\/plain<\/getcontenttype>/);
		}
	}
	await patch('<remove><prop><displayname/><getcontenttype/></prop></remove>');
	let xml = await read('<allprop/>');
	assert.match(xml, /<displayname>file\.bin<\/displayname>/);
	assert.match(xml, /<getcontenttype>application\/octet-stream<\/getcontenttype>/);
});

test('root PROPFIND reads its own properties once and reuses inline data during enumeration', async () => {
	let bucket = createBucket([createObject('file.bin')]);
	let config = { sidecarPrefix: '.meta' };
	let body =
		'<propertyupdate xmlns="DAV:"><set><prop><label xmlns="urn:custom">Root only</label></prop></set></propertyupdate>';
	let patch = await handleProppatch(request('PROPPATCH', '', {}, body), bucket, config);
	assert.match(await patch.text(), /200 OK/);
	let gets = [];
	let get = bucket.get;
	bucket.get = (key) => {
		gets.push(key);
		return get(key);
	};
	for (let depth of ['0', '1', 'infinity']) {
		let query = '<propfind xmlns="DAV:"><prop><label xmlns="urn:custom"/></prop></propfind>';
		let response = await handlePropfind(request('PROPFIND', '', { Depth: depth }, query), bucket, config);
		let xml = await response.text();
		assert.match(xml.split('</response>')[0], /<href>\/<\/href>[\s\S]*>Root only<\/label>/);
		assert.equal(xml.match(/Root only/g)?.length, 1);
		assert.equal(xml.match(/<response>/g)?.length, depth === '0' ? 1 : 2);
		assert.doesNotMatch(xml, /\.meta/);
		assert.deepEqual(gets.splice(0), depth === '0' ? ['.meta/.json'] : []);
	}
	// 旧格式没有内联元数据；只为列举中确实存在的根记录补读正文。
	bucket.objects.get('.meta/.json').customMetadata = {};
	let legacy = await handlePropfind(request('PROPFIND', '', { Depth: '1' }), bucket, config);
	assert.match(await legacy.text(), />Root only<\/label>/);
	assert.deepEqual(gets, ['.meta/.json']);
});

test('collections without a stored object do not advertise a bogus ETag', async () => {
	let bucket = createBucket();
	let created = await handleMkcol(request('MKCOL', 'Bettbox/'), bucket);
	assert.equal(created.status, 201);

	let response = await handlePropfind(
		request(
			'PROPFIND',
			'Bettbox/',
			{ Depth: '0' },
			'<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>',
		),
		bucket,
	);
	assert.equal(response.status, 207);

	let body = await response.text();
	assert.doesNotMatch(body, /undefined/);
});

test('PUT rejects Content-Range without truncating, creating or modifying an object', async () => {
	const file = createObject('file.bin', { bodyText: 'abcdef', etag: 'original' });
	const bucket = createBucket([file]);
	for (const [path, range] of [
		[file.key, 'bytes 2-3/6'],
		['absent', 'bytes 0-1/6'],
		[file.key, ''],
	]) {
		const headers = { 'Content-Range': range, 'Content-Length': '2' };
		if (path === file.key) headers['If-Match'] = '"original"';
		const response = await handlePut(request('PUT', path, headers, 'XY'), bucket);
		assert.equal(response.status, 400, path);
	}
	assert.deepEqual(bucket.operations, { put: [], delete: [] });
	assert.equal(await (await handleGet(request('GET', file.key), bucket)).text(), 'abcdef');
	assert.equal((await handleHead(request('HEAD', 'absent'), bucket)).status, 404);
});

test('conditional PUT uses HTTP seconds and protects the version checked before writing', async () => {
	let file = createObject('file.bin', { etag: 'abc', uploaded: new Date('2024-01-01T00:00:00.999Z') });
	let current = 'Mon, 01 Jan 2024 00:00:00 GMT';
	let past = 'Sun, 31 Dec 2023 23:59:59 GMT';
	for (let [headers, expected] of [
		[{ 'If-Unmodified-Since': current }, 204],
		[{ 'If-Unmodified-Since': past }, 412],
		[{ 'If-Match': '"abc"', 'If-Unmodified-Since': past }, 204],
		[{ 'If-Match': 'W/"abc"' }, 412],
		[{ 'If-None-Match': 'W/"abc"' }, 412],
		[{ 'If-None-Match': '*' }, 412],
	]) {
		let response = await handlePut(request('PUT', file.key, headers, 'new'), createConditionalBucket([file]));
		assert.equal(response.status, expected, JSON.stringify(headers));
	}
	for (let existing of [true, false]) {
		let bucket = createConditionalBucket(existing ? [file] : []);
		let put = bucket.put;
		bucket.put = async (...args) => {
			bucket.objects.set(file.key, createObject(file.key, { bodyText: 'concurrent' }));
			return put(...args);
		};
		let headers = existing ? { 'If-Unmodified-Since': current } : { 'If-None-Match': '*' };
		let response = await handlePut(request('PUT', file.key, headers, 'new'), bucket);
		assert.equal(response.status, 412);
		assert.equal(await (await handleGet(request('GET', file.key), bucket)).text(), 'concurrent');
	}
});

test('PUT rechecks the request URI DAV If version when an external writer changes the object', async () => {
	const file = createObject('file.bin', { etag: 'abc', bodyText: 'before' });
	for (const [condition, initial, change] of [
		['(["abc"])', file, 'replace'],
		['</file.bin> (["no"]) (["abc"])', file, 'delete'],
		['<http://example.com/file.bin> (Not ["other"])', file, 'replace'],
		['(Not ["other"])', null, 'create'],
	]) {
		const bucket = createConditionalBucket(initial ? [initial] : []);
		const put = bucket.put;
		let attempts = 0;
		bucket.put = async (key, ...args) => {
			if (key === file.key) {
				attempts++;
				if (change === 'delete') bucket.objects.delete(key);
				else bucket.objects.set(key, createObject(key, { bodyText: 'external' }));
			}
			return put(key, ...args);
		};
		const response = await dispatchHandler(request('PUT', file.key, { If: condition }, 'local'), bucket);
		assert.equal(attempts, 1, condition);
		assert.equal(response.status, 412, condition);
		assert.equal(bucket.objects.get(file.key)?.bodyText, change === 'delete' ? undefined : 'external');
	}
});

test('PUT binds the ETag checked in the matching DAV list, not another URI or an unsuccessful alternative', async () => {
	const file = createObject('file.bin', { etag: 'abc' });
	const other = createObject('other', { etag: 'xyz' });
	for (const [condition, expected] of [
		['</other> (["xyz"])', 204],
		['(Not <DAV:no-lock>)', 204],
		['(["stale"]) (Not <DAV:no-lock>)', 204],
		['(["abc"] <urn:uuid:unknown>) (Not <DAV:no-lock>)', 204],
		['</other> (["xyz"]) </file.bin> (["abc"])', 412],
	]) {
		const bucket = createConditionalBucket([file, other]);
		const put = bucket.put;
		bucket.put = async (key, ...args) => {
			bucket.objects.set(key, createObject(key, { bodyText: 'external' }));
			return put(key, ...args);
		};
		const response = await handlePut(request('PUT', file.key, { If: condition }), bucket);
		assert.equal(response.status, expected, condition);
		assert.equal(bucket.objects.get(file.key).bodyText, expected === 412 ? 'external' : '');
	}
});

test('invalid entity tag lists never reach R2 as conditions or authorize a write', async () => {
	let bucket = createBucket([createObject('file.bin', { etag: 'abc', bodyText: 'unchanged' })]);
	for (let value of ['junk"abc"', '"abc"junk', 'w/"abc"', '"open', '*, "abc"', '"abc", broken']) {
		for (let name of ['If-Match', 'If-None-Match']) {
			for (let method of ['GET', 'HEAD', 'PUT']) {
				let req = request(method, 'file.bin', { [name]: value }, method === 'PUT' ? 'new' : undefined);
				let response = await { GET: handleGet, HEAD: handleHead, PUT: handlePut }[method](req, bucket);
				assert.equal(response.status, 400, `${method} ${name}: ${value}`);
				if (method === 'HEAD') assert.equal(response.body, null);
			}
		}
	}
	assert.equal(bucket.operations.put.length, 0);
	let response = await handleGet(request('GET', 'file.bin', { 'If-Match': '"other,tag", "abc"' }), bucket);
	assert.equal(await response.text(), 'unchanged');
});

test('GET and HEAD reject invalid tags before reading a file, collection or root from R2', async (t) => {
	const bucket = createBucket([createObject('docs/a')]);
	for (const op of ['head', 'get', 'list']) t.mock.method(bucket, op);
	for (const path of ['docs/a', 'missing', '', 'docs/', 'missing/']) {
		for (const method of ['GET', 'HEAD']) {
			for (const header of ['If-Match', 'If-None-Match']) {
				const response = await dispatchHandler(request(method, path, { [header]: 'invalid' }), bucket);
				assert.equal(response.status, 400, `${method} /${path} ${header}`);
				if (method === 'HEAD') assert.equal(response.body, null);
			}
		}
	}
	for (const op of ['head', 'get', 'list']) assert.equal(bucket[op].mock.callCount(), 0, op);
});

test('GET and HEAD apply collection existence conditions without treating a marker ETag as a listing validator', async () => {
	const bucket = createBucket([
		createObject('docs/a'),
		createObject('legacy', { etag: 'marker', customMetadata: { resourcetype: '<collection />' } }),
		createObject('.__sidecar__/empty.json', { bodyText: '{"kind":"directory"}' }),
	]);
	for (const method of ['GET', 'HEAD']) {
		for (const path of ['', 'docs/', 'legacy/', 'empty/', 'missing/']) {
			for (const [headers, status] of [
				[{ 'If-Match': '*' }, 200],
				[{ 'If-None-Match': '*' }, 304],
				[{ 'If-Match': '"marker"', 'If-None-Match': '*' }, 412],
				[{ 'If-None-Match': '"marker"' }, 200],
			]) {
				const response = await dispatchHandler(request(method, path, headers), bucket);
				assert.equal(
					response.status,
					path === 'missing/' ? 404 : status,
					`${method} /${path} ${JSON.stringify(headers)}`,
				);
				if (method === 'HEAD' || response.status === 304) assert.equal(response.body, null);
				assert.equal(response.headers.has('ETag'), false);
			}
		}
	}
});

test('conditional reads use HTTP seconds, ETag priority and the correct failure status', async () => {
	let bucket = createBucket([
		createObject('file.bin', { etag: 'abc', bodyText: 'abc', uploaded: new Date('2024-01-01T00:00:00.999Z') }),
	]);
	let current = 'Mon, 01 Jan 2024 00:00:00 GMT';
	let past = 'Sun, 31 Dec 2023 23:59:59 GMT';
	for (let [headers, expected] of [
		[{ 'If-Unmodified-Since': past }, 412],
		[{ 'If-Unmodified-Since': current }, 200],
		[{ 'If-Modified-Since': current }, 304],
		[{ 'If-Modified-Since': past }, 200],
		[{ 'If-None-Match': 'W/"abc"' }, 304],
		[{ 'If-Match': 'W/"abc"' }, 412],
		[{ 'If-Match': '"a", "abc"', 'If-Unmodified-Since': past }, 200],
		[{ 'If-None-Match': '"no"', 'If-Modified-Since': current }, 200],
		[{ 'If-Match': '"no"', 'If-None-Match': '*', Range: 'bytes=100-' }, 412],
		[{ 'If-None-Match': '*', Range: 'bytes=100-' }, 304],
	]) {
		for (let method of ['GET', 'HEAD']) {
			let response = await dispatchHandler(request(method, 'file.bin', headers), bucket);
			assert.equal(response.status, expected, `${method} ${JSON.stringify(headers)}`);
			if (expected === 304) assert.equal(response.headers.get('ETag'), '"abc"');
			if (method === 'HEAD' || expected === 304) assert.equal(response.body, null);
		}
	}
});

test('GET without a Range header returns the full body with 200', async () => {
	let body = new TextEncoder().encode('backup-bytes');
	let bucket = {
		async get() {
			return {
				key: 'backup.zip',
				size: body.byteLength,
				etag: 'abc',
				httpEtag: '"abc"',
				uploaded: new Date('2024-01-01T00:00:00.000Z'),
				httpMetadata: { contentType: 'application/zip' },
				customMetadata: {},
				range: { offset: 0, length: body.byteLength },
				body: new Response(body).body,
			};
		},
	};

	let response = await handleGet(request('GET', 'backup.zip'), bucket);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('Content-Range'), null);
	assert.equal(response.headers.get('Content-Length'), String(body.byteLength));
	assert.deepEqual(new Uint8Array(await response.arrayBuffer()), body);
});

function createRangeObject(size, bodyText, etag = '"abc"') {
	let body = new TextEncoder().encode(bodyText);
	return {
		key: 'file.bin',
		size,
		etag: etag.replace(/^"|"$/g, ''),
		httpEtag: etag,
		uploaded: new Date('2024-01-01T00:00:00.000Z'),
		httpMetadata: {},
		customMetadata: {},
		body,
	};
}

test('GET answers 416 for an unsatisfiable Range instead of returning 206', async () => {
	let object = createRangeObject(10, '0123456789');
	let bucket = {
		async get() {
			// Miniflare 对不可满足的 Range 仍返回整个对象，这里复现该行为。
			return { ...object, range: { offset: 0, length: 10 }, body: new Response(object.body).body };
		},
	};

	let response = await handleGet(request('GET', 'file.bin', { Range: 'bytes=100-200' }), bucket);
	assert.equal(response.status, 416);
	assert.equal(response.headers.get('Content-Range'), 'bytes */10');
});

test('GET answers 416 when the bucket reports an unsatisfiable Range as missing', async () => {
	let object = createRangeObject(10, '0123456789');
	let bucket = {
		async get() {
			return null;
		},
		async head() {
			return object;
		},
	};

	let response = await handleGet(request('GET', 'file.bin', { Range: 'bytes=-0' }), bucket);
	assert.equal(response.status, 416);
	assert.equal(response.headers.get('Content-Range'), 'bytes */10');
});

test('GET ignores a malformed Range header and returns the full object', async () => {
	let object = createRangeObject(10, '0123456789');
	let seen = [];
	let bucket = {
		async get(key, options = {}) {
			seen.push(options);
			return { ...object, body: new Response(object.body).body };
		},
	};

	let response = await handleGet(request('GET', 'file.bin', { Range: 'apples' }), bucket);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('Content-Range'), null);
	assert.equal(seen[0].range, undefined);
	assert.deepEqual(new Uint8Array(await response.arrayBuffer()), object.body);
});

test('GET ignores Range when If-Range does not match', async () => {
	let object = createRangeObject(10, '0123456789');
	let seen = [];
	let bucket = {
		async head() {
			return object;
		},
		async get(key, options = {}) {
			seen.push(options);
			return { ...object, body: new Response(object.body).body };
		},
	};

	let response = await handleGet(request('GET', 'file.bin', { Range: 'bytes=0-3', 'If-Range': '"other"' }), bucket);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('Content-Range'), null);
	assert.equal(seen[0].range, undefined);
	assert.deepEqual(new Uint8Array(await response.arrayBuffer()), object.body);
});

test('GET honors Range when If-Range matches', async () => {
	let object = createRangeObject(10, '0123456789');
	let bucket = {
		async head() {
			return object;
		},
		async get() {
			return { ...object, range: { offset: 0, length: 4 }, body: new Response(object.body.slice(0, 4)).body };
		},
	};

	let response = await handleGet(request('GET', 'file.bin', { Range: 'bytes=0-3', 'If-Range': '"abc"' }), bucket);
	assert.equal(response.status, 206);
	assert.equal(response.headers.get('Content-Range'), 'bytes 0-3/10');
	assert.equal(await response.text(), '0123');
});

test('GET never splices a newer version into an If-Range download', async () => {
	let original = createRangeObject(6, 'AAAAAA', '"a"');
	let next = createRangeObject(6, 'BBBBBB', '"b"');
	let response = await handleGet(request('GET', 'file.bin', { Range: 'bytes=3-', 'If-Range': '"a"' }), {
		async head() {
			return original;
		},
		async get(key, options = {}) {
			if (options.range) {
				return { ...next, range: { offset: 3, length: 3 }, body: new Response('BBB').body };
			}
			return { ...next, body: new Response(next.body).body };
		},
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('Content-Range'), null);
	assert.equal(response.headers.get('ETag'), '"b"');
	assert.equal(await response.text(), 'BBBBBB');
});

test('If-Range does not mistake a cached HEAD for a file deleted before GET', async () => {
	let bucket = createBucket([createObject('file.bin', { bodyText: 'abcdef', etag: 'abc' })]);
	let get = bucket.get;
	bucket.get = async (key, options) => {
		await bucket.delete(key);
		return get(key, options);
	};
	for (let validator of ['"abc"', 'Mon, 01 Jan 2024 00:00:00 GMT']) {
		bucket.objects.set('file.bin', createObject('file.bin', { bodyText: 'abcdef', etag: 'abc' }));
		let response = await dispatchHandler(
			request('GET', 'file.bin', { Range: 'bytes=2-', 'If-Range': validator }),
			bucket,
		);
		assert.equal(response.status, 404);
		assert.equal(response.headers.get('Content-Range'), null);
	}
});

test('If-Range requires an exact date or strong ETag for GET and HEAD', async () => {
	let object = createRangeObject(6, 'abcdef');
	object.uploaded = new Date('2024-01-01T00:00:00.999Z');
	let bucket = {
		async head() {
			return object;
		},
		async get(key, options = {}) {
			if (options.range) return { ...object, range: { offset: 3, length: 3 }, body: new Response('def').body };
			return { ...object, body: new Response('abcdef').body };
		},
	};
	for (let [validator, expected] of [
		['Mon, 01 Jan 2024 00:00:01 GMT', 200],
		['Mon, 01 Jan 2024 00:00:00 GMT', 206],
		['W/"abc"', 200],
		['invalid', 200],
	]) {
		for (let handler of [handleGet, handleHead]) {
			let method = handler === handleGet ? 'GET' : 'HEAD';
			let response = await handler(request(method, 'file.bin', { Range: 'bytes=3-', 'If-Range': validator }), bucket);
			assert.equal(response.status, expected, `${method} ${validator}`);
			assert.equal(await response.text(), method === 'HEAD' ? '' : expected === 206 ? 'def' : 'abcdef');
		}
	}
});

test('HEAD reports the same Range decision as GET', async () => {
	let object = createRangeObject(10, '0123456789');
	let bucket = {
		async head() {
			return object;
		},
	};

	let response = await handleHead(request('HEAD', 'file.bin', { Range: 'bytes=0-3' }), bucket);
	assert.equal(response.status, 206);
	assert.equal(response.headers.get('Content-Range'), 'bytes 0-3/10');
	assert.equal(response.headers.get('Content-Length'), '4');
});
