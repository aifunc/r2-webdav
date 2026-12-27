// @ts-check
// Shared by the Worker and the unbundled Node maintenance scripts.
export const DEFAULT_SIDECAR_PREFIX = '.__sidecar__';
export const SIDECAR_INLINE_METADATA_KEY = 'sidecar';
export const SIDECAR_INLINE_METADATA_MAX_BYTES = 4096;
const CUSTOM_METADATA_BUDGET = 8192;
const encoder = new TextEncoder();

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isPlainObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// R2 keys are already decoded. Empty is reserved for the virtual WebDAV root, never a legacy marker.
/** @param {string} path */
export function isCanonicalResourcePath(path) {
	return !/[\\\0]/.test(path) && path.split('/').every((part) => part && part !== '.' && part !== '..');
}

/** @param {string} path @param {string} prefix */
export function isReservedWebdavPath(path, prefix) {
	return path === prefix || path.startsWith(`${prefix}/`);
}

// A record under the metadata prefix can itself name a reserved path. Never treat that path as user data.
/** @param {string} key @param {string} prefix @param {string} [suffix] */
export function sidecarResourcePath(key, prefix, suffix = '.json') {
	if (!key.endsWith(suffix) || !key.startsWith(`${prefix}/`)) return null;
	const path = key.slice(prefix.length + 1, -suffix.length);
	return isReservedWebdavPath(path, prefix) ? null : path;
}

/** @param {unknown} value @returns {value is import('./types.js').LockDetails} */
export function isLockDetails(value) {
	return (
		isPlainObject(value) &&
		typeof value.token === 'string' &&
		(typeof value.owner === 'string' || value.owner === undefined) &&
		typeof value.timeout === 'string' &&
		typeof value.root === 'string' &&
		typeof value.expiresAt === 'number' &&
		Number.isFinite(value.expiresAt) &&
		(value.scope === 'exclusive' || value.scope === 'shared') &&
		(value.depth === '0' || value.depth === 'infinity')
	);
}

/** @param {unknown} value @returns {value is import('./types.js').DeadProperty} */
export function isDeadProperty(value) {
	return (
		isPlainObject(value) &&
		typeof value.namespaceURI === 'string' &&
		typeof value.localName === 'string' &&
		(value.prefix === null || typeof value.prefix === 'string') &&
		typeof value.valueXml === 'string'
	);
}

// Miniflare counts a whole string as two bytes per code unit if any character exceeds Latin-1.
/** @param {string} value */
function localStorageBytes(value) {
	return /[^\x00-\xff]/.test(value) ? value.length * 2 : value.length;
}

/**
 * @param {string} body
 * @param {Record<string, string>} [existing]
 * @param {number} [bytes]
 */
export function inlineSidecarMetadata(body, existing, bytes = encoder.encode(body).byteLength) {
	if (bytes > SIDECAR_INLINE_METADATA_MAX_BYTES) return undefined;
	const keyBytes = SIDECAR_INLINE_METADATA_KEY.length;
	if (!existing && keyBytes + body.length * 2 <= CUSTOM_METADATA_BUDGET) return { [SIDECAR_INLINE_METADATA_KEY]: body };

	// Enforce both estimates independently; the local model is not a guarantee about remote R2.
	let utf8 = keyBytes + bytes;
	let local = keyBytes + localStorageBytes(body);
	for (const [key, value] of Object.entries(existing ?? {})) {
		if (key === SIDECAR_INLINE_METADATA_KEY) continue;
		utf8 += encoder.encode(key).byteLength + encoder.encode(value).byteLength;
		local += localStorageBytes(key) + localStorageBytes(value);
	}
	if (Math.max(utf8, local) > CUSTOM_METADATA_BUDGET) return undefined;
	return { ...existing, [SIDECAR_INLINE_METADATA_KEY]: body };
}

// Cleanup must neither block the remaining R2 operations nor replace their result with a cancellation error.
/** @param {R2ObjectBody} object */
export function discardUnreadBody(object) {
	void object.body?.cancel?.().catch(() => {});
}

/** @param {unknown} error */
export function isMetadataTooLargeError(error) {
	if (!isPlainObject(error)) return false;
	if (error.code !== undefined) return error.code === 10012 || error.code === '10012';
	// workerd may report the R2 code only in the message. A key ending in (10012) is not sufficient.
	return (
		typeof error.message === 'string' &&
		/(?:metadata headers exceed the maximum allowed metadata size|metadata too large)\.? \(10012\)$/i.test(
			error.message,
		)
	);
}

/**
 * @param {R2Bucket} bucket
 * @param {string} key
 * @param {string} body
 * @param {R2PutOptions} [options]
 */
export async function putSidecarBody(bucket, key, body, options) {
	const customMetadata = inlineSidecarMetadata(body, options?.customMetadata);
	if (customMetadata) {
		try {
			return await bucket.put(key, body, { ...options, customMetadata });
		} catch (error) {
			if (!isMetadataTooLargeError(error)) throw error;
		}
	}
	// A stale inline value would shadow the new body. Keep the original conditions and all other fields.
	if (options?.customMetadata?.[SIDECAR_INLINE_METADATA_KEY] !== undefined) {
		const metadata = { ...options.customMetadata };
		delete metadata[SIDECAR_INLINE_METADATA_KEY];
		options = { ...options, customMetadata: metadata };
	}
	return bucket.put(key, body, options);
}

/** @param {unknown} value */
export function resolveSidecarPrefix(value, { strict = false } = {}) {
	if (value === undefined) return DEFAULT_SIDECAR_PREFIX;
	const prefix = typeof value === 'string' ? value.replace(/^\/+|\/+$/g, '') : '';
	// Keep the Worker's historical fallback. Maintenance must never silently switch namespaces.
	if (strict && (!prefix.startsWith('.') || !isCanonicalResourcePath(prefix))) {
		throw new Error(
			'Invalid SIDECAR_PREFIX: use a dot-prefixed path without empty, . or .. segments, backslashes or NUL.',
		);
	}
	return prefix.startsWith('.') ? prefix : DEFAULT_SIDECAR_PREFIX;
}
