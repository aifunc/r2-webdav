import { getLockDetails } from '../domain/locks';
import { getResourceHref, isCollectionObject } from '../domain/path';
import { DAV_NAMESPACE, DEAD_PROPERTY_PREFIX, RAW_XML_DAV_PROPERTIES } from '../shared/constants';
import { escapeXml } from '../shared/escape';
import {
	cleanXmlText,
	isSafeStoredProperty,
	parseXmlDocument,
	readStoredProperty,
	renderPropertyXml,
	serializeNodeChildren,
	XMLNS_NAMESPACE,
	XML_NAMESPACE,
} from '../shared/property-xml.js';
import type { DavProperties, DeadProperty, LockDetails, PropfindRequest, ProppatchOperation } from '../shared/types';

export { escapeXml } from '../shared/escape';

const SUPPORTED_LOCK_XML = ['exclusive', 'shared']
	.map((scope) => `<lockentry><lockscope><${scope} /></lockscope><locktype><write /></locktype></lockentry>`)
	.join('');

function containsOnlyText(element: Element): boolean {
	return Array.from(element.childNodes).every(
		(node) => node.nodeType === node.TEXT_NODE || node.nodeType === node.CDATA_SECTION_NODE,
	);
}

function renderLockOwner(owner: string | undefined): string {
	if (typeof owner !== 'string' || !owner) return '';
	// New and old LOCK requests stored serialized children, but older metadata can also contain plain text.
	// Decode text exactly once. Rebuild a lone DAV:href from its text, never echo arbitrary stored markup.
	let document = /[<&]/.test(owner) ? parseXmlDocument(`<owner>${owner}</owner>`) : null;
	if (document?.childNodes.length === 1) {
		let root = document.documentElement;
		if (containsOnlyText(root)) return `<owner>${escapeXml(root.textContent ?? '')}</owner>`;
		if (root.childNodes.length === 1 && root.firstChild?.nodeType === root.ELEMENT_NODE) {
			let href = root.firstChild as Element;
			if (
				href.namespaceURI === DAV_NAMESPACE &&
				href.localName === 'href' &&
				containsOnlyText(href) &&
				Array.from(href.attributes).every((attr) => attr.namespaceURI === XMLNS_NAMESPACE)
			) {
				return `<owner><href>${escapeXml(href.textContent ?? '')}</href></owner>`;
			}
		}
	}
	return `<owner>${escapeXml(cleanXmlText(owner))}</owner>`;
}

function renderActiveLock(lockDetail: LockDetails): string {
	return `<activelock><locktype><write /></locktype><lockscope><${lockDetail.scope} /></lockscope><depth>${lockDetail.depth}</depth>${renderLockOwner(lockDetail.owner)}<timeout>${escapeXml(lockDetail.timeout)}</timeout><locktoken><href>urn:uuid:${escapeXml(lockDetail.token)}</href></locktoken><lockroot><href>${escapeXml(lockDetail.root)}</href></lockroot></activelock>`;
}

export function getLockDiscovery(locks: LockDetails[], localRoot?: string): string {
	let now = Date.now();
	let xml = '';
	for (let lock of locks) {
		// 旧记录可能仍写着 Infinite；发现时只报告尚未到期的实际剩余秒数。
		let seconds = Math.ceil((lock.expiresAt - now) / 1000);
		if (seconds > 0) xml += renderActiveLock({ ...lock, root: localRoot ?? lock.root, timeout: `Second-${seconds}` });
	}
	return xml;
}

const PROPPATCH_ACTIONS = new Set<ProppatchOperation['action']>(['set', 'remove']);
const PROPFIND_MODES = new Set(['propname', 'prop', 'allprop']);
const LOCK_INFO_FIELDS = new Set(['lockscope', 'locktype', 'owner']);
type DavPropertyResolver = (
	object: R2Object | null | undefined,
	context: { isCollection: boolean; resourceKey: string },
) => string | undefined;
const DAV_PROPERTY_RESOLVERS = {
	creationdate: (object) => object?.uploaded.toISOString(),
	displayname: (_object, context) => getDisplayName(context.resourceKey),
	getcontentlanguage: (object) => object?.httpMetadata?.contentLanguage,
	getcontentlength: (object) => (object === null || object === undefined ? '0' : object.size.toString()),
	getcontenttype: (object) => object?.httpMetadata?.contentType,
	getetag: (object) => object?.httpEtag ?? (typeof object?.etag === 'string' ? `"${object.etag}"` : undefined),
	getlastmodified: (object) => object?.uploaded.toUTCString(),
	resourcetype: (object) =>
		object === null || object === undefined ? '<collection />' : (object.customMetadata?.resourcetype ?? ''),
	supportedlock: () => SUPPORTED_LOCK_XML,
	lockdiscovery: (object, context) =>
		object === null || object === undefined ? '' : getLockDiscoveryValue(object, context.isCollection),
} satisfies Record<keyof DavProperties, DavPropertyResolver>;

export function renderDavProperty(propName: string, value: string): string {
	let content = RAW_XML_DAV_PROPERTIES.has(propName) ? value : escapeXml(value);
	return `<${propName}>${content}</${propName}>`;
}

function getDisplayName(resourceKey: string): string | undefined {
	if (resourceKey === '') {
		return undefined;
	}
	return resourceKey.split('/').pop();
}

export function getDeadPropertyKey(namespaceURI: string, localName: string): string {
	return `${DEAD_PROPERTY_PREFIX}${encodeURIComponent(namespaceURI)}:${encodeURIComponent(localName)}`;
}

export function getDeadProperty(
	metadata: Record<string, string> | undefined,
	namespaceURI: string,
	localName: string,
): DeadProperty | null {
	let key = getDeadPropertyKey(namespaceURI, localName);
	let value = metadata?.[key];
	if (value === undefined) {
		return null;
	}
	return parseDeadProperty(key, value);
}

export function getDeadProperties(metadata: Record<string, string> | undefined): DeadProperty[] {
	if (metadata === undefined) {
		return [];
	}
	return Object.entries(metadata)
		.filter(([key]) => key.startsWith(DEAD_PROPERTY_PREFIX))
		.flatMap(([key, value]) => {
			let property = parseDeadProperty(key, value);
			return property === null ? [] : [property];
		});
}

function parseDeadProperty(key: string, value: string): DeadProperty | null {
	try {
		let property = readStoredProperty(JSON.parse(value));
		return property && getDeadPropertyKey(property.namespaceURI, property.localName) === key ? property : null;
	} catch {
		return null;
	}
}

export function renderPropertyElement(property: DeadProperty): string {
	return renderPropertyXml(property);
}

export function renderEmptyPropertyElement(property: DeadProperty): string {
	return renderPropertyXml(property, true);
}

function getElementProperty(element: Element): DeadProperty | null {
	if (element.getElementsByTagNameNS(DAV_NAMESPACE, '*').length) {
		return null;
	}
	// Older DAV-prefixed properties may have inherited DAV: for unprefixed children. Make the
	// absence of a default namespace explicit on new subtrees so they need no legacy exception.
	if (element.prefix && element.namespaceURI === DAV_NAMESPACE && !element.lookupNamespaceURI('')) {
		for (let child of getChildElements(element)) {
			if (!child.hasAttribute('xmlns')) child.setAttributeNS(XMLNS_NAMESPACE, 'xmlns', '');
		}
	}
	let valueXml = serializeNodeChildren(element);
	if (valueXml === null) {
		return null;
	}
	let attributes: Record<string, string> = Object.create(null);
	for (let i = 0; i < element.attributes.length; i++) {
		let attr = element.attributes[i];
		if (attr.namespaceURI === XMLNS_NAMESPACE) {
			// Namespace bindings for the element itself are emitted from its expanded name.
			if (!attr.prefix || attr.localName === element.prefix) continue;
		} else if (attr.prefix && attr.prefix !== 'xml' && attr.prefix !== element.prefix) {
			attributes[`xmlns:${attr.prefix}`] = attr.namespaceURI!;
		}
		attributes[attr.name] = attr.value;
	}
	// The nearest xml:lang applies, including an explicit empty value cancelling inheritance.
	for (
		let node = element.parentNode;
		attributes['xml:lang'] === undefined && node?.nodeType === element.ELEMENT_NODE;
		node = node.parentNode
	) {
		let parent = node as Element;
		if (parent.hasAttributeNS(XML_NAMESPACE, 'lang'))
			attributes['xml:lang'] = parent.getAttributeNS(XML_NAMESPACE, 'lang')!;
	}
	return {
		namespaceURI: element.namespaceURI ?? '',
		localName: element.localName,
		prefix: element.prefix,
		valueXml,
		...(Object.keys(attributes).length ? { attributes } : {}),
	};
}

function getChildElements(element: Element): Element[] {
	let children: Element[] = [];
	for (let child = element.firstChild; child !== null; child = child.nextSibling) {
		if (child.nodeType === child.ELEMENT_NODE) {
			children.push(child as Element);
		}
	}
	return children;
}

function getDavRoot(body: string, name: string): Element | null {
	let root = parseXmlDocument(body)?.documentElement;
	return root?.namespaceURI === DAV_NAMESPACE && root.localName === name ? root : null;
}

function getChildElementProperties(element: Element): DeadProperty[] | null {
	let properties: DeadProperty[] = [];
	for (let child of getChildElements(element)) {
		let property = getElementProperty(child);
		if (!property) return null;
		properties.push(property);
	}
	return properties;
}

export type ParsedLockRequest = {
	scope: LockDetails['scope'];
	owner: string | undefined;
};

export function parseLockRequest(body: string): ParsedLockRequest | null {
	let root = parseXmlDocument(body)?.documentElement;
	if (root?.localName !== 'lockinfo') return null;
	// Some legacy clients send a wholly unqualified LOCK. Never mix that syntax with DAV instructions.
	let namespace = root.namespaceURI ?? '';
	if (namespace && namespace !== DAV_NAMESPACE) return null;
	let fields = new Map<string, Element>();
	for (let field of getChildElements(root)) {
		if (!LOCK_INFO_FIELDS.has(field.localName)) continue;
		if ((field.namespaceURI ?? '') !== namespace || fields.has(field.localName)) return null;
		fields.set(field.localName, field);
	}
	let lockscope = fields.get('lockscope');
	let locktype = fields.get('locktype');
	if (!lockscope || !locktype) return null;
	let scopes = getChildElements(lockscope);
	let types = getChildElements(locktype);
	if (scopes.length !== 1 || types.length !== 1) return null;
	if ((scopes[0].namespaceURI ?? '') !== namespace || (types[0].namespaceURI ?? '') !== namespace) return null;
	let scope = scopes[0].localName;
	if ((scope !== 'shared' && scope !== 'exclusive') || types[0].localName !== 'write') return null;
	let ownerElement = fields.get('owner');
	let owner: string | undefined;
	if (ownerElement !== undefined) {
		let serializedOwner = serializeNodeChildren(ownerElement);
		if (serializedOwner === null) {
			return null;
		}
		owner = serializedOwner.trim() || undefined;
	}
	return { scope, owner };
}

export function parsePropfindRequest(body: string): PropfindRequest | null {
	if (body.trim() === '') {
		return { mode: 'allprop' };
	}
	let root = getDavRoot(body, 'propfind');
	if (!root) return null;
	let modes = getChildElements(root).filter((child) => PROPFIND_MODES.has(child.localName));
	if (modes.length !== 1 || modes[0].namespaceURI !== DAV_NAMESPACE) return null;
	let mode = modes[0].localName;
	if (mode === 'allprop' || mode === 'propname') return { mode };
	let properties = getChildElementProperties(modes[0]);
	return properties ? { mode: 'prop', properties } : null;
}

export function parseProppatchRequest(body: string): { operations: ProppatchOperation[] } | null {
	let root = getDavRoot(body, 'propertyupdate');
	if (!root) return null;
	let operations: ProppatchOperation[] = [];
	for (let actionElement of getChildElements(root)) {
		let action = actionElement.localName as ProppatchOperation['action'];
		if (!PROPPATCH_ACTIONS.has(action)) continue;
		if (actionElement.namespaceURI !== DAV_NAMESPACE) return null;
		let props = getChildElements(actionElement).filter((child) => child.localName === 'prop');
		if (props.length !== 1 || props[0].namespaceURI !== DAV_NAMESPACE) return null;
		let properties = getChildElementProperties(props[0]);
		if (!properties?.length) return null;
		for (let property of properties) {
			// Namespace expansion can push the serialized fragment over a storage/read budget.
			if (action === 'set' && !isSafeStoredProperty(property)) return null;
			operations.push({ action, property });
		}
	}
	return operations.length ? { operations } : null;
}

function getLockDiscoveryValue(object: R2Object, isCollection: boolean): string {
	let lockDetails = getLockDetails(object.customMetadata);
	if (lockDetails.length === 0) {
		return '';
	}
	return getLockDiscovery(
		lockDetails.map((lockDetail: LockDetails) => ({
			...lockDetail,
			root: getResourceHref(object.key, isCollection),
		})),
	);
}

export function fromR2Object(
	object: R2Object | null | undefined,
	resourceKey: string = object?.key ?? '',
): DavProperties {
	let context = {
		isCollection: object === null || object === undefined ? true : isCollectionObject(object),
		resourceKey,
	};

	return Object.fromEntries(
		(Object.entries(DAV_PROPERTY_RESOLVERS) as [keyof DavProperties, DavPropertyResolver][]).map(
			([key, resolveValue]) => [key, resolveValue(object, context)],
		),
	) as DavProperties;
}

export function getLivePropertyValue(
	object: R2Object | null,
	property: DeadProperty,
	resourceKey: string = object?.key ?? '',
): string | undefined {
	if (property.namespaceURI !== DAV_NAMESPACE) {
		return undefined;
	}
	return fromR2Object(object, resourceKey)[property.localName as keyof DavProperties];
}

export function renderPropstat(status: string, properties: string[]): string {
	if (properties.length === 0) {
		return '';
	}
	return `
		<propstat>
			<prop>
			${properties.join('\n				')}
			</prop>
			<status>${status}</status>
		</propstat>`;
}
