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
	buildInternalDeleteIfHeader,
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

function createObject(key, options = {}) {
	let bodyText = options.bodyText ?? '';
	return {
		key,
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

test('internal DELETE forwards only lock tokens from If', () => {
	assert.equal(
		buildInternalDeleteIfHeader('(<urn:uuid:token-1>) (["etag-1"])', 'http://example.com/source', 'target'),
		'(<urn:uuid:token-1>)',
	);
	assert.equal(buildInternalDeleteIfHeader('(["etag-1"])', 'http://example.com/source', 'target'), null);
	assert.equal(buildInternalDeleteIfHeader(null, 'http://example.com/source', 'target'), null);
});

test('internal DELETE preserves target-tagged If conditions', () => {
	assert.equal(
		buildInternalDeleteIfHeader('</target> (["target-etag"])', 'http://example.com/source', 'target'),
		'</target>(["target-etag"])',
	);
	assert.equal(buildInternalDeleteIfHeader('</source> (["source-etag"])', 'http://example.com/source', 'target'), null);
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
