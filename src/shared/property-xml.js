// @ts-check
// This module is also imported directly by the unbundled Node migration tools.
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { isDeadProperty, isPlainObject } from './sidecar-format.js';

export const MAX_XML_BODY_BYTES = 1024 * 1024;
export const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
export const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';
const MAX_XML_NODE_COUNT = 20_000;
const MAX_XML_ELEMENT_DEPTH = 64;
const MAX_XML_ATTRIBUTE_COUNT = 5_000;
const INVALID_XML_CHAR = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const INVALID_REFERENCE = /&(?!#(?:[0-9]+|x[\da-fA-F]+);|(?:amp|lt|gt|quot|apos);)/;
const serializer = new XMLSerializer();
const encoder = new TextEncoder();

/** @param {string} value */
export function cleanXmlText(value) {
	return value.replace(new RegExp(INVALID_XML_CHAR, 'gu'), '\uFFFD');
}

/** @param {string | null} prefix @param {string} uri */
function validNamespace(prefix, uri) {
	return (
		typeof uri === 'string' &&
		(!prefix || !!uri) &&
		prefix !== 'xmlns' &&
		uri !== XMLNS_NAMESPACE &&
		(prefix === 'xml') === (uri === XML_NAMESPACE) &&
		!/[\s<>"{}|\\^`]/.test(uri)
	);
}

// xmldom does not report unbound prefixes, reserved bindings or duplicate expanded attribute names.
/** @param {Element} element */
function validElement(element) {
	if (!validNamespace(element.prefix, element.namespaceURI ?? '')) return false;
	const names = new Set();
	for (let i = 0; i < element.attributes.length; i++) {
		const attr = element.attributes[i];
		if (INVALID_XML_CHAR.test(attr.value)) return false;
		if (attr.namespaceURI === XMLNS_NAMESPACE) {
			if (!validNamespace(attr.prefix ? attr.localName : null, attr.value)) return false;
		} else if (!validNamespace(attr.prefix, attr.namespaceURI ?? '')) {
			return false;
		}
		const name = `${attr.namespaceURI ?? ''}\0${attr.localName}`;
		if (names.has(name)) return false;
		names.add(name);
	}
	return true;
}

/** @param {Document} document */
function validDocument(document) {
	let count = 0;
	let attributes = 0;
	/** @type {{node: Node, depth: number}[]} */
	const stack = [{ node: document, depth: 0 }];
	while (stack.length) {
		const { node, depth } = /** @type {{node: Node, depth: number}} */ (stack.pop());
		if (++count > MAX_XML_NODE_COUNT || node.nodeType === node.DOCUMENT_TYPE_NODE) return false;
		if (node.nodeValue && INVALID_XML_CHAR.test(node.nodeValue)) return false;
		if (node.nodeType === node.ELEMENT_NODE) {
			const element = /** @type {Element} */ (node);
			attributes += element.attributes.length;
			if (depth > MAX_XML_ELEMENT_DEPTH || attributes > MAX_XML_ATTRIBUTE_COUNT || !validElement(element)) return false;
		} else if (node.nodeType === node.TEXT_NODE && node.parentNode === document && node.nodeValue?.trim()) {
			return false;
		} else if (node.nodeType === node.COMMENT_NODE && /--|-$/.test(node.nodeValue ?? '')) {
			return false;
		} else if (
			node.nodeType === node.PROCESSING_INSTRUCTION_NODE &&
			/^xml$/i.test(node.nodeName) &&
			node !== document.firstChild
		) {
			return false;
		}
		for (let child = node.firstChild; child; child = child.nextSibling) {
			stack.push({ node: child, depth: node.nodeType === node.ELEMENT_NODE ? depth + 1 : depth });
		}
	}
	return true;
}

// xmldom can accept literal '<' in attributes, bare '&' in text, and silently drop stray end tags.
// Check these before parsing, excluding comments, CDATA and processing instructions.
/** @param {string} body */
function validMarkup(body) {
	const markup = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(?![!?])(?:[^<>"']|"[^"<]*"|'[^'<]*')*>/y;
	const open = [];
	let end = 0;
	for (;;) {
		const start = body.indexOf('<', end);
		const text = body.slice(end, start === -1 ? undefined : start);
		if (INVALID_REFERENCE.test(text) || text.includes(']]>')) return false;
		if (start === -1) return open.length === 0;
		markup.lastIndex = start;
		const tag = markup.exec(body)?.[0];
		if (!tag) return false;
		end = markup.lastIndex;
		if (tag[1] === '?' || tag[1] === '!') continue;
		if (tag[1] === '/') {
			if (open.pop() !== tag.slice(2, -1).trimEnd()) return false;
		} else {
			if (open.length > MAX_XML_ELEMENT_DEPTH || INVALID_REFERENCE.test(tag)) return false;
			if (!tag.endsWith('/>')) open.push(/^<([^\s/>]+)/.exec(tag)?.[1]);
		}
	}
}

/** @param {string} body @returns {Document | null} */
export function parseXmlDocument(body) {
	if (
		!body ||
		body.length > MAX_XML_BODY_BYTES ||
		encoder.encode(body).length > MAX_XML_BODY_BYTES ||
		!validMarkup(body)
	)
		return null;
	try {
		let failed = false;
		const document = new DOMParser({
			errorHandler: () => {
				failed = true;
			},
		}).parseFromString(body, 'application/xml');
		if (failed || !document.documentElement || !validDocument(document)) return null;
		return document;
	} catch {
		return null;
	}
}

/** @param {Node} node */
export function serializeNodeChildren(node) {
	let xml = '';
	try {
		for (let child = node.firstChild; child; child = child.nextSibling) {
			xml += serializer.serializeToString(child, false, undefined, { requireWellFormed: true });
			if (xml.length > MAX_XML_BODY_BYTES) return null;
		}
	} catch {
		return null;
	}
	return xml.replace(/\r/g, '&#13;');
}

/** @param {string} value */
function attributeValue(value) {
	return value.replace(/[\t\n\r<&"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** @param {import('./types.js').DeadProperty} property */
export function renderPropertyXml(property, namesOnly = false) {
	const { prefix, localName, namespaceURI, valueXml } = property;
	const name = prefix ? `${prefix}:${localName}` : localName;
	let attrs = ` xmlns${prefix ? `:${prefix}` : ''}="${attributeValue(namespaceURI)}"`;
	if (namesOnly) return `<${name}${attrs} />`;
	// A prefixed property must not pass the surrounding DAV default namespace to its unqualified children.
	if (prefix && valueXml.includes('<')) attrs += ' xmlns=""';
	for (const [name, value] of Object.entries(property.attributes ?? {})) {
		attrs += ` ${name}="${attributeValue(value)}"`;
	}
	return `<${name}${attrs}>${valueXml}</${name}>`;
}

/** @param {unknown} property @returns {import('./types.js').DeadProperty | null} */
export function readStoredProperty(property) {
	if (!isDeadProperty(property)) return null;
	const { prefix, localName, namespaceURI, valueXml, attributes } = property;
	if (prefix === '' || !validNamespace(prefix, namespaceURI) || valueXml.length > MAX_XML_BODY_BYTES) return null;
	if (attributes !== undefined && !isPlainObject(attributes)) return null;
	const entries = Object.entries(attributes ?? {});
	if (
		entries.length > MAX_XML_ATTRIBUTE_COUNT ||
		entries.some(([name, value]) => name === 'xmlns' || typeof value !== 'string')
	)
		return null;
	const xml = renderPropertyXml(property);
	// Pre-isolation records with a DAV prefix may have inherited DAV: for unqualified descendants.
	const doc = parseXmlDocument(prefix && namespaceURI === 'DAV:' ? xml.replace(' xmlns=""', ' xmlns="DAV:"') : xml);
	if (!doc || doc.childNodes.length !== 1) return null;
	const root = doc.documentElement;
	if (
		root.prefix !== prefix ||
		root.localName !== localName ||
		(root.namespaceURI ?? '') !== namespaceURI ||
		entries.some(([name, value]) => !root.hasAttribute(name) || root.getAttribute(name) !== value) ||
		root.getElementsByTagNameNS('DAV:', '*').length
	)
		return null;
	// Only a fresh serialization of the checked DOM is suitable for a multistatus response.
	const checked = serializeNodeChildren(root);
	return checked === null ? null : { ...property, valueXml: checked };
}

/** @param {unknown} property @returns {property is import('./types.js').DeadProperty} */
export function isSafeStoredProperty(property) {
	return readStoredProperty(property) !== null;
}
