// @ts-check
// Both the Worker and the unbundled maintenance script must account for every field before retiring a marker.
import { isSafeStoredProperty } from './property-xml.js';
import {
	discardUnreadBody,
	isCanonicalResourcePath,
	isLockDetails,
	isPlainObject,
	SIDECAR_INLINE_METADATA_KEY,
} from './sidecar-format.js';

/** @typedef {import('./types.js').DirectorySidecar} DirectorySidecar */
/** @typedef {import('./types.js').LockDetails} LockDetails */
/** @typedef {import('./types.js').DeadProperty} DeadProperty */

const DEAD_PROPERTY_PREFIX = 'dead_property:';
const DEFAULT_LOCK_TIMEOUT = 3600;
const LEGACY_LOCK_METADATA_KEYS = {
	depth: 'lock_depth',
	expiresAt: 'lock_expires_at',
	owner: 'lock_owner',
	root: 'lock_root',
	scope: 'lock_scope',
	timeout: 'lock_timeout',
	token: 'lock_token',
};
const LOCK_METADATA_KEY = 'lock_records';
const LEGACY_LOCK_KEYS = new Set(Object.values(LEGACY_LOCK_METADATA_KEYS));
const LOCK_FIELDS = new Set(Object.keys(LEGACY_LOCK_METADATA_KEYS));
const PROPERTY_FIELDS = new Set(['namespaceURI', 'localName', 'prefix', 'valueXml', 'attributes']);
const SIDECAR_FIELDS = new Set(['kind', 'uploaded', 'locks', 'props']);

/** @param {string} key @param {unknown} property @returns {property is DeadProperty} */
function isMappedProperty(key, property) {
	return (
		isSafeStoredProperty(property) &&
		Object.keys(property).every((field) => PROPERTY_FIELDS.has(field)) &&
		key ===
			`${DEAD_PROPERTY_PREFIX}${encodeURIComponent(property.namespaceURI)}:${encodeURIComponent(property.localName)}`
	);
}

/** @param {string} value @returns {unknown} */
function parseJson(value) {
	try {
		return JSON.parse(value);
	} catch {
		return undefined;
	}
}

/**
 * @param {Record<string, string> | undefined} metadata
 * @returns {DirectorySidecar | undefined}
 */
export function readLegacyDirectoryMarker(metadata, { comparable = false, now = Date.now() } = {}) {
	if (metadata?.resourcetype !== '<collection />') return undefined;
	/** @type {import('./types.js').DirectorySidecarProps} */
	const props = {};
	let singleLock = false;
	for (const [key, value] of Object.entries(metadata)) {
		if (key === 'resourcetype' || key === LOCK_METADATA_KEY) continue;
		if (LEGACY_LOCK_KEYS.has(key)) {
			singleLock = true;
			continue;
		}
		if (!key.startsWith(DEAD_PROPERTY_PREFIX)) return undefined;
		const property = parseJson(value);
		if (!isMappedProperty(key, property)) return undefined;
		props[key] = property;
	}

	/** @type {unknown} */
	let records = [];
	if (metadata[LOCK_METADATA_KEY] !== undefined) {
		if (singleLock) return undefined;
		records = parseJson(metadata[LOCK_METADATA_KEY]);
	} else if (singleLock) {
		records = [
			Object.fromEntries(Object.entries(LEGACY_LOCK_METADATA_KEYS).map(([field, key]) => [field, metadata[key]])),
		];
	}
	if (!Array.isArray(records)) return undefined;
	const locks = [];
	for (const record of records) {
		if (!isPlainObject(record) || Object.keys(record).some((key) => !LOCK_FIELDS.has(key))) return undefined;
		const {
			depth = '0',
			owner,
			root = '/',
			scope = 'exclusive',
			timeout = `Second-${DEFAULT_LOCK_TIMEOUT}`,
			token,
		} = record;
		const missingExpiry = record.expiresAt === undefined;
		if (
			!missingExpiry &&
			typeof record.expiresAt !== 'number' &&
			!(typeof record.expiresAt === 'string' && /^\d+$/.test(record.expiresAt))
		)
			return undefined;
		const expiresAt = missingExpiry ? now + DEFAULT_LOCK_TIMEOUT * 1000 : Number(record.expiresAt);
		const lock = { depth, expiresAt, owner: owner ?? undefined, root, scope, timeout, token };
		if (!isLockDetails(lock) || !token || !timeout || !Number.isSafeInteger(expiresAt) || expiresAt <= 0)
			return undefined;
		if (expiresAt <= now) continue;
		// Zero is not a valid stored deadline. Match only a missing legacy deadline to one assigned on retry.
		if (comparable && missingExpiry) lock.expiresAt = 0;
		locks.push(lock);
	}
	return { kind: 'directory', ...(locks.length ? { locks } : {}), ...(Object.keys(props).length ? { props } : {}) };
}

/** @param {R2Object} object */
function hasHttpMetadata(object) {
	return Object.values(object.httpMetadata ?? {}).some((value) => value !== undefined && value !== '');
}

/** @param {R2Object} marker */
export function convertDirectoryMarker(marker) {
	if (
		marker.size !== 0 ||
		!isCanonicalResourcePath(marker.key) ||
		!(marker.uploaded instanceof Date) ||
		!Number.isFinite(marker.uploaded.getTime()) ||
		hasHttpMetadata(marker)
	)
		return undefined;
	const sidecar = readLegacyDirectoryMarker(marker.customMetadata);
	return sidecar && { ...sidecar, uploaded: marker.uploaded };
}

// Do not let a local timezone, a normalized invalid calendar day, or sub-millisecond truncation decide equality.
/** @param {unknown} value */
function parseUploaded(value) {
	if (
		typeof value !== 'string' ||
		!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
	)
		return undefined;
	const date = new Date(value);
	const day = value.slice(0, 10);
	if (!Number.isFinite(date.getTime()) || !new Date(day).toISOString().startsWith(day)) return undefined;
	return date;
}

/** @param {string} payload @returns {DirectorySidecar | undefined} */
export function parseDirectorySidecar(payload) {
	const parsed = parseJson(payload);
	if (
		!isPlainObject(parsed) ||
		parsed.kind !== 'directory' ||
		Object.keys(parsed).some((field) => !SIDECAR_FIELDS.has(field))
	)
		return undefined;
	const { props = {}, locks = [] } = parsed;
	if (!isPlainObject(props) || !Array.isArray(locks)) return undefined;
	/** @type {Record<string, DeadProperty>} */
	const mapped = {};
	for (const [key, property] of Object.entries(props)) {
		if (!isMappedProperty(key, property)) return undefined;
		mapped[key] = property;
	}
	for (const lock of locks) {
		if (
			!isLockDetails(lock) ||
			Object.keys(lock).some((key) => !LOCK_FIELDS.has(key)) ||
			!lock.token ||
			!lock.timeout ||
			!Number.isSafeInteger(lock.expiresAt) ||
			lock.expiresAt <= 0
		)
			return undefined;
	}
	const uploaded = parseUploaded(parsed.uploaded);
	if (parsed.uploaded !== undefined && !uploaded) return undefined;
	const active = locks.filter((lock) => lock.expiresAt > Date.now());
	return {
		kind: 'directory',
		...(Object.keys(mapped).length && { props: mapped }),
		...(active.length && { locks: active }),
		uploaded,
	};
}

/** @param {LockDetails} lock */
export function getLockSignature(lock) {
	return JSON.stringify([lock.token, lock.owner, lock.scope, lock.depth, lock.timeout, lock.root]);
}

// Count both signature and exact deadline multiplicities. A wildcard consumes a signature, never a specific deadline.
/** @param {LockDetails[]} actual @param {LockDetails[]} expected */
function matchesLocks(actual, expected) {
	if (actual.length !== expected.length) return false;
	/** @type {Map<string, number>} */
	const counts = new Map();
	for (const lock of actual) {
		const signature = getLockSignature(lock);
		for (const key of [signature, `${signature}:${lock.expiresAt}`]) counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	for (const lock of expected) {
		const signature = getLockSignature(lock);
		for (const key of lock.expiresAt === 0 ? [signature] : [signature, `${signature}:${lock.expiresAt}`]) {
			const count = counts.get(key);
			if (!count) return false;
			counts.set(key, count - 1);
		}
	}
	return true;
}

/** @param {DeadProperty} left @param {DeadProperty | undefined} right */
function matchesProperty(left, right) {
	const a = left.attributes ?? {};
	const b = right?.attributes ?? {};
	return (
		right !== undefined &&
		left.namespaceURI === right.namespaceURI &&
		left.localName === right.localName &&
		left.prefix === right.prefix &&
		left.valueXml === right.valueXml &&
		Object.keys(a).length === Object.keys(b).length &&
		Object.keys(a).every((key) => a[key] === b[key])
	);
}

/** @param {DirectorySidecar} existing @param {DirectorySidecar} expected */
export function matchesDirectoryMetadata(existing, expected) {
	const props = Object.entries(expected.props ?? {});
	return (
		props.length === Object.keys(existing.props ?? {}).length &&
		props.every(([key, property]) => matchesProperty(property, existing.props?.[key])) &&
		matchesLocks(existing.locks ?? [], expected.locks ?? [])
	);
}

/** @param {DirectorySidecar} existing @param {Record<string, string> | undefined} metadata */
export function matchesLegacyDirectoryMarker(existing, metadata) {
	const legacy = readLegacyDirectoryMarker(metadata, { comparable: true });
	if (!legacy || !metadata) return false;
	// LOCK/PROPPATCH can leave a bare marker. The verified sidecar then owns all properties and locks.
	return Object.keys(metadata).length === 1 || matchesDirectoryMetadata(existing, legacy);
}

/** @typedef {{ version: string, body?: string }} ExpectedDirectory */

/** @param {R2ObjectBody | null} stored @param {ExpectedDirectory} [expected] */
export async function readStoredDirectory(stored, expected) {
	if (!stored) return undefined;
	if (expected && (!expected.version || stored.version !== expected.version)) {
		discardUnreadBody(stored);
		return undefined;
	}
	const body = await stored.text();
	const inline = stored.customMetadata?.[SIDECAR_INLINE_METADATA_KEY];
	if (
		(expected?.body !== undefined && expected.body !== body) ||
		(inline !== undefined && inline !== body) ||
		hasHttpMetadata(stored) ||
		Object.keys(stored.customMetadata ?? {}).some((key) => key !== SIDECAR_INLINE_METADATA_KEY)
	)
		return undefined;
	const parsed = parseDirectorySidecar(body);
	if (!parsed) return undefined;
	const uploaded = parsed.uploaded ?? stored.uploaded;
	return uploaded instanceof Date && Number.isFinite(uploaded.getTime()) ? { ...parsed, uploaded } : undefined;
}

/** @param {R2ObjectBody | null} stored @param {R2Object} marker @param {ExpectedDirectory} [expected] */
export async function readMatchingDirectory(stored, marker, expected) {
	const parsed = await readStoredDirectory(stored, expected);
	if (
		!parsed ||
		parsed.uploaded.getTime() !== marker.uploaded.getTime() ||
		!matchesLegacyDirectoryMarker(parsed, marker.customMetadata)
	)
		return undefined;
	return parsed;
}
