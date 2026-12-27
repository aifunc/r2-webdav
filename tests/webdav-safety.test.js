import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOMParser } from '@xmldom/xmldom';

import { handleCopy, handleLock, handleMove, handlePropfind, handleProppatch } from '../src/webdav/index.js';

const TRANSFER_METHOD_CASES = [
	{
		name: 'COPY',
		handler: handleCopy,
	},
	{
		name: 'MOVE',
		handler: handleMove,
	},
];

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

function createFileObject(key) {
	return {
		key,
		size: 0,
		etag: 'etag',
		uploaded: new Date('2024-01-01T00:00:00.000Z'),
		httpMetadata: {},
		customMetadata: {},
	};
}

function createPropertyBucket(customMetadata = {}) {
	const objects = new Map([['file', { ...createFileObject('file'), customMetadata }]]);
	const writes = [];
	return {
		writes,
		async head(key) {
			return objects.get(key) ?? null;
		},
		async get(key) {
			const object = objects.get(key);
			return object ? { ...object, text: async () => object.body ?? '' } : null;
		},
		async put(key, body, options) {
			writes.push(key);
			const object = {
				...createFileObject(key),
				body: await new Response(body).text(),
				customMetadata: options.customMetadata,
			};
			objects.set(key, object);
			return object;
		},
	};
}

function setProperties(bucket, properties) {
	const patch = new Request('http://example.com/file', {
		method: 'PROPPATCH',
		body: `<D:propertyupdate xmlns:D="DAV:" xmlns:x="urn:test"><D:set><D:prop>${properties}</D:prop></D:set></D:propertyupdate>`,
	});
	return handleProppatch(patch, bucket);
}

async function findProperties(bucket, body) {
	const find = new Request('http://example.com/file', { method: 'PROPFIND', headers: { Depth: '0' }, body });
	const response = await handlePropfind(find, bucket);
	assert.equal(response.status, 207);
	return parseResponse(response);
}

async function parseResponse(response) {
	const parser = new DOMParser({ errorHandler: (_, message) => assert.fail(message) });
	return parser.parseFromString(await response.text(), 'application/xml');
}

function requestLock(bucket, body) {
	return handleLock(new Request('http://example.com/file', { method: 'LOCK', headers: { Depth: '0' }, body }), bucket);
}

test('LOCK and later PROPFIND preserve one DAV:href and never promote escaped owner text to XML', async () => {
	for (const [ownerXml, expectedText, href] of [
		['<D:href>mailto:a?x=1&amp;y=&lt;b&gt;</D:href>', 'mailto:a?x=1&y=<b>', true],
		['<href xmlns="DAV:">https://example.com/</href>', 'https://example.com/', true],
		['Alice &amp; Bob &lt;team&gt;', 'Alice & Bob <team>', false],
		['&lt;href xmlns="DAV:"&gt;literal&lt;/href&gt;', '<href xmlns="DAV:">literal</href>', false],
	]) {
		const bucket = createPropertyBucket();
		const response = await requestLock(
			bucket,
			`<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner>${ownerXml}</D:owner></D:lockinfo>`,
		);
		assert.equal(response.status, 201);
		for (const doc of [await parseResponse(response), await findProperties(bucket)]) {
			const owner = doc.getElementsByTagNameNS('DAV:', 'owner').item(0);
			assert.equal(owner.getElementsByTagNameNS('DAV:', 'href').length, href ? 1 : 0);
			assert.equal(owner.textContent, expectedText);
		}
	}
});

test('PROPFIND renders legacy and untrusted owner strings as text without adding protocol elements', async () => {
	for (const owner of [
		'Old <name> & partner',
		'legacy\u0000owner',
		'<href xmlns="urn:foreign">external</href>',
		'<href xmlns="DAV:"><response/></href>',
		'<href xmlns="DAV:" id="extension">text</href>',
		'<href xmlns="DAV:">a</href><href xmlns="DAV:">b</href>',
		'</owner><response xmlns="DAV:"/><owner>',
	]) {
		const bucket = createPropertyBucket({
			lock_token: 'legacy',
			lock_owner: owner,
			lock_expires_at: String(Date.now() + 60_000),
		});
		const doc = await findProperties(bucket);
		const node = doc.getElementsByTagNameNS('DAV:', 'owner').item(0);
		assert.equal(node.getElementsByTagName('*').length, 0);
		assert.equal(node.textContent, owner.replace('\u0000', '\uFFFD'));
		assert.equal(doc.getElementsByTagNameNS('DAV:', 'response').length, 1);
	}
	const record = { token: 'legacy', owner: { text: 'invalid' }, expiresAt: Date.now() + 60_000 };
	const doc = await findProperties(createPropertyBucket({ lock_records: JSON.stringify([record]) }));
	assert.equal(doc.getElementsByTagNameNS('DAV:', 'owner').length, 0);
	assert.equal(doc.getElementsByTagNameNS('DAV:', 'activelock').length, 1);
});

test('LOCK rejects mixed or ambiguous protocol elements', async () => {
	for (const content of [
		'<lockscope><D:exclusive/></lockscope><D:locktype><D:write/></D:locktype>',
		'<D:lockscope><D:exclusive/><D:shared/></D:lockscope><D:locktype><D:write/></D:locktype>',
		'<D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><x:owner>name</x:owner>',
		'<D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner/><D:owner/>',
	]) {
		const bucket = createPropertyBucket();
		const response = await requestLock(bucket, `<D:lockinfo xmlns:D="DAV:" xmlns:x="urn:test">${content}</D:lockinfo>`);
		assert.equal(response.status, 400, content);
		assert.equal((await findProperties(bucket)).getElementsByTagNameNS('DAV:', 'activelock').length, 0);
	}
});

test('PROPPATCH rejects empty or foreign instructions before writing any property', async () => {
	const instruction = '<D:set><D:prop><x:label>value</x:label></D:prop></D:set>';
	for (const body of [
		`<x:propertyupdate xmlns:D="DAV:" xmlns:x="urn:test">${instruction}</x:propertyupdate>`,
		'<propertyupdate><set><prop><label/></prop></set></propertyupdate>',
		...[
			'',
			'<D:set/>',
			'<D:remove><D:prop/></D:remove>',
			'<x:set><D:prop><x:label/></D:prop></x:set>',
			'<D:SET><D:prop><x:label/></D:prop></D:SET>',
			'<D:set><x:prop><x:label/></x:prop></D:set>',
			'<D:set><D:prop><x:label/></D:prop><D:prop><x:other/></D:prop></D:set>',
			`${instruction}<x:remove><D:prop><x:label/></D:prop></x:remove>`,
			`${instruction}<D:remove><D:prop/></D:remove>`,
			'<D:set><D:prop><missing:label/></D:prop></D:set>',
			'<D:set><D:prop><x:label missing:id="1"/></D:prop></D:set>',
			'<D:set><D:prop><x:label xmlns:xml="urn:wrong"/></D:prop></D:set>',
			'<D:set><D:prop><x:label xmlns:m="urn:test" m:id="a" x:id="b"/></D:prop></D:set>',
		].map((actions) => `<D:propertyupdate xmlns:D="DAV:" xmlns:x="urn:test">${actions}</D:propertyupdate>`),
	]) {
		const bucket = createPropertyBucket();
		const response = await handleProppatch(
			new Request('http://example.com/file', { method: 'PROPPATCH', body }),
			bucket,
		);
		assert.equal(response.status, 400, body);
		assert.deepEqual(bucket.writes, [], body);
	}
});

test('PROPFIND only interprets DAV request elements, without restricting custom property names', async () => {
	const bucket = createPropertyBucket();
	for (const body of [
		'<propfind xmlns="urn:test"><allprop xmlns="DAV:"/></propfind>',
		'<propfind xmlns="DAV:"><prop xmlns="urn:test"><label/></prop></propfind>',
		'<propfind xmlns="DAV:"><propname xmlns=""/></propfind>',
		'<propfind xmlns="DAV:"><allprop xmlns="urn:test"/></propfind>',
		'<propfind xmlns="DAV:"><allprop/><propname/></propfind>',
	]) {
		const response = await handlePropfind(
			new Request('http://example.com/file', { method: 'PROPFIND', headers: { Depth: '0' }, body }),
			bucket,
		);
		assert.equal(response.status, 400, body);
	}
	const doc = await findProperties(bucket, '<propfind xmlns="DAV:"><prop><set xmlns="urn:test"/></prop></propfind>');
	assert.equal(doc.getElementsByTagNameNS('urn:test', 'set').length, 1);
});

test('PROPFIND preserves unqualified and namespaced descendants of prefixed dead properties set by PROPPATCH', async () => {
	const bucket = createPropertyBucket();
	const updated = await setProperties(
		bucket,
		'<x:label><child/><x:group><nested/></x:group><item xmlns="urn:inner"><leaf/><plain xmlns=""/></item></x:label>',
	);
	assert.equal(updated.status, 207);
	assert.match(await updated.text(), /200 OK/);

	for (const body of [undefined, '<propfind xmlns="DAV:" xmlns:y="urn:test"><prop><y:label/></prop></propfind>']) {
		const doc = await findProperties(bucket, body);
		const label = doc.getElementsByTagNameNS('urn:test', 'label').item(0);
		assert.ok(label);
		assert.equal(label.parentNode.namespaceURI, 'DAV:');
		assert.deepEqual(
			Array.from(label.getElementsByTagName('*'), (node) => [node.localName, node.namespaceURI ?? '']),
			[
				['child', ''],
				['group', 'urn:test'],
				['nested', ''],
				['item', 'urn:inner'],
				['leaf', 'urn:inner'],
				['plain', ''],
			],
		);
	}
});

test('PROPPATCH keeps inherited xml:lang, attribute namespaces and escaped attribute values on PROPFIND', async () => {
	const bucket = createPropertyBucket();
	const response = await handleProppatch(
		new Request('http://example.com/file', {
			method: 'PROPPATCH',
			body: `<D:propertyupdate xmlns:D="DAV:" xmlns:x="urn:test" xmlns:m="urn:meta" xml:lang="fr">
				<D:set xml:lang="zh-Hant"><D:prop>
					<x:label m:id="&lt;tag&gt;&amp;&quot;&#10;" x:level="1" note="note"><child m:id="2"/></x:label>
					<name xmlns="urn:test" xmlns:m="urn:local" m:id="3" xml:lang="de">Text</name>
					<plain xml:lang=""/>
				</D:prop></D:set>
			</D:propertyupdate>`,
		}),
		bucket,
	);
	assert.equal(response.status, 207);
	const xmlNamespace = 'http://www.w3.org/XML/1998/namespace';
	for (const query of [
		undefined,
		'<d:propfind xmlns:d="DAV:" xmlns:q="urn:test"><d:prop><q:label/><q:name/><plain/></d:prop></d:propfind>',
	]) {
		const doc = await findProperties(bucket, query);
		const label = doc.getElementsByTagNameNS('urn:test', 'label').item(0);
		assert.equal(label.getAttributeNS(xmlNamespace, 'lang'), 'zh-Hant');
		assert.equal(label.getAttributeNS('urn:meta', 'id'), '<tag>&"\n');
		assert.equal(label.getAttributeNS('urn:test', 'level'), '1');
		assert.equal(label.getAttribute('note'), 'note');
		assert.equal(label.firstChild.namespaceURI ?? '', '');
		assert.equal(label.firstChild.getAttributeNS('urn:meta', 'id'), '2');
		const name = doc.getElementsByTagNameNS('urn:test', 'name').item(0);
		assert.equal(name.getAttributeNS(xmlNamespace, 'lang'), 'de');
		assert.equal(name.getAttributeNS('urn:local', 'id'), '3');
		const plain = doc.getElementsByTagName('plain').item(0);
		assert.equal(plain.hasAttributeNS(xmlNamespace, 'lang'), true);
		assert.equal(plain.getAttributeNS(xmlNamespace, 'lang'), '');
	}
	const names = await findProperties(bucket, '<propfind xmlns="DAV:"><propname/></propfind>');
	assert.equal(names.getElementsByTagNameNS('urn:test', 'label').item(0).hasAttribute('note'), false);
});

test('PROPPATCH rejects a nested element in the default DAV namespace', async () => {
	const bucket = createPropertyBucket();
	const response = await setProperties(bucket, '<x:label><child><response xmlns="DAV:"/></child></x:label>');
	assert.equal(response.status, 400);
	const doc = await findProperties(bucket);
	assert.equal(doc.getElementsByTagNameNS('urn:test', 'label').length, 0);
});

test('PROPPATCH distinguishes new unqualified descendants of a DAV property from ambiguous legacy XML', async () => {
	const bucket = createPropertyBucket();
	const response = await setProperties(bucket, '<D:label><child/><x:group><nested/></x:group></D:label>');
	assert.equal(response.status, 207);
	const doc = await findProperties(bucket);
	const label = doc.getElementsByTagNameNS('DAV:', 'label').item(0);
	assert.ok(label);
	assert.deepEqual(
		Array.from(label.getElementsByTagName('*'), (node) => node.namespaceURI ?? ''),
		['', 'urn:test', ''],
	);
});

test('PROPFIND isolates legacy custom XML and omits legacy properties with DAV descendants', async () => {
	const property = (namespaceURI, prefix, localName, valueXml) =>
		JSON.stringify({ namespaceURI, prefix, localName, valueXml });
	const bucket = createPropertyBucket({
		'dead_property:urn%3Atest:label': property('urn:test', 'x', 'label', '<child/>'),
		'dead_property:urn%3Atest:explicit': property('urn:test', 'x', 'explicit', '<response xmlns="DAV:"/>'),
		'dead_property:DAV%3A:inherited': property('DAV:', null, 'inherited', '<response/>'),
		'dead_property:DAV%3A:implicit': property('DAV:', 'D', 'implicit', '<response/>'),
		'dead_property:DAV%3A:prefixed': property('DAV:', 'D', 'prefixed', '<D:response/>'),
	});
	const doc = await findProperties(bucket);
	const label = doc.getElementsByTagNameNS('urn:test', 'label').item(0);
	assert.ok(label);
	assert.equal(label.firstChild.localName, 'child');
	assert.equal(label.firstChild.namespaceURI ?? '', '');
	assert.equal(doc.getElementsByTagNameNS('DAV:', 'response').length, 1);
	assert.equal(doc.getElementsByTagNameNS('urn:test', 'explicit').length, 0);
	assert.equal(doc.getElementsByTagNameNS('DAV:', 'inherited').length, 0);
	assert.equal(doc.getElementsByTagNameNS('DAV:', 'implicit').length, 0);
	assert.equal(doc.getElementsByTagNameNS('DAV:', 'prefixed').length, 0);
});

test('PROPFIND ignores malformed stored XML, unsafe expanded names and values outside the XML budget', async () => {
	const property = { namespaceURI: 'urn:test', prefix: 'x', localName: 'safe', valueXml: 'ok' };
	const invalid = [
		{ localName: 'bad name' },
		{ prefix: 'x:y' },
		{ prefix: 'xml' },
		{ namespaceURI: '' },
		{ namespaceURI: 'http://www.w3.org/2000/xmlns/' },
		{ valueXml: '<unbound:value/>' },
		{ valueXml: '<truncated>' },
		{ valueXml: '<child/></extra>' },
		{ valueXml: '<child note="bad < attribute"/>' },
		{ valueXml: 'bad & text' },
		{ valueXml: '&#0;' },
		{ valueXml: '<?xml?>' },
		{ attributes: { 'bad name': 'x' } },
		{ attributes: { 'missing:attribute': 'x' } },
		{ attributes: { 'xmlns:x': 'urn:other' } },
		{ attributes: { 'xmlns:m': 'DAV:' }, valueXml: '<m:response/>' },
		{ attributes: { 'xml:lang': 1 } },
		{ attributes: { id: '\u0001' } },
		{ attributes: Object.fromEntries(Array.from({ length: 5001 }, (_, i) => [`a${i}`, 'x'])) },
		{ valueXml: '<child/>'.repeat(20_001) },
		{ valueXml: '<a>'.repeat(65) + '</a>'.repeat(65) },
		{ valueXml: 'a'.repeat(1024 * 1024 + 1) },
	];
	const metadata = { 'dead_property:urn%3Atest:safe': JSON.stringify(property) };
	for (const [index, fields] of invalid.entries()) {
		metadata[`dead_property:urn%3Atest:bad${index}`] = JSON.stringify({
			...property,
			localName: `bad${index}`,
			...fields,
		});
	}
	const doc = await findProperties(createPropertyBucket(metadata));
	assert.equal(doc.getElementsByTagNameNS('urn:test', 'safe').item(0).textContent, 'ok');
	assert.deepEqual(
		Array.from(doc.getElementsByTagName('*'), (element) => element.localName).filter((name) => name.startsWith('bad')),
		[],
	);
});

test('PROPFIND does not trust an old property stored under a different expanded name', async () => {
	const bucket = createPropertyBucket({
		'dead_property:urn%3Atest:label': JSON.stringify({
			namespaceURI: 'DAV:',
			localName: 'displayname',
			prefix: 'D',
			valueXml: 'wrong',
		}),
	});
	const all = await findProperties(bucket);
	assert.equal(all.getElementsByTagNameNS('DAV:', 'displayname').item(0).textContent, 'file');
	const named = await findProperties(
		bucket,
		'<propfind xmlns="DAV:"><prop><label xmlns="urn:test"/></prop></propfind>',
	);
	assert.equal(named.getElementsByTagNameNS('DAV:', 'displayname').length, 0);
	assert.match(named.getElementsByTagNameNS('DAV:', 'status').item(0).textContent, /404/);
});

function createAncestorConflictBucket() {
	const operations = {
		put: [],
		delete: [],
	};

	return {
		operations,
		async head(key) {
			if (key === 'parent' || key === 'parent/child') {
				return createCollectionObject(key);
			}
			if (key === 'parent/child/file.txt') {
				return createFileObject(key);
			}
			return null;
		},
		async get(key) {
			if (key === 'parent/child' || key === 'parent/child/file.txt') {
				return {
					body: new Uint8Array(),
					httpMetadata: {},
				};
			}
			return null;
		},
		async put(key) {
			operations.put.push(key);
		},
		async delete(key) {
			operations.delete.push(key);
		},
		async list(options) {
			if (options.prefix === 'parent/child/') {
				return {
					objects: [],
					truncated: false,
				};
			}
			return {
				objects: [],
				truncated: false,
			};
		},
	};
}

for (const { name, handler } of TRANSFER_METHOD_CASES) {
	test(`${name} rejects moving a collection to its ancestor path`, async () => {
		const bucket = createAncestorConflictBucket();
		const request = new Request('http://example.com/parent/child/', {
			method: name,
			headers: {
				Destination: 'http://example.com/parent/',
			},
		});

		const response = await handler(request, bucket);

		assert.equal(response.status, 400);
		assert.deepEqual(bucket.operations.put, []);
		assert.deepEqual(bucket.operations.delete, []);
	});

	test(`${name} rejects transferring a file to an ancestor collection`, async () => {
		const bucket = createAncestorConflictBucket();
		const request = new Request('http://example.com/parent/child/file.txt', {
			method: name,
			headers: {
				Destination: 'http://example.com/parent/child/',
			},
		});

		const response = await handler(request, bucket);

		assert.equal(response.status, 400);
		assert.deepEqual(bucket.operations.put, []);
		assert.deepEqual(bucket.operations.delete, []);
	});
}
