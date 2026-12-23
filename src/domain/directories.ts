import { DEAD_PROPERTY_PREFIX } from '../shared/constants.js';
import { DEFAULT_SIDECAR_CONFIG, getSidecarPrefix } from '../shared/sidecar';
import type {
	DeadProperty,
	DirectorySidecar,
	FileSidecar,
	LegacyDirectoryMarker,
	LockDetails,
	ResourceSidecar,
	SidecarConfig,
} from '../shared/types.js';
import { getLockDetails, stripLockMetadata, withLockMetadata } from './locks.js';
import { readSidecarThroughRequestCache } from './request-cache.js';

const DIRECTORY_SIDECAR_SUFFIX = '.json';
const LOCK_SCOPES: LockDetails['scope'][] = ['exclusive', 'shared'];
const LOCK_DEPTHS: LockDetails['depth'][] = ['0', 'infinity'];
export const SIDECAR_INLINE_METADATA_KEY = 'sidecar';
const SIDECAR_INLINE_METADATA_MAX_BYTES = 4096;
const sidecarEncoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeResourcePath(resourcePath: string): string {
	return resourcePath.replace(/^\/+|\/+$/g, '');
}

function isLockDetails(value: unknown): value is LockDetails {
	if (!isPlainObject(value)) {
		return false;
	}

	let scope = value.scope as LockDetails['scope'] | undefined;
	let depth = value.depth as LockDetails['depth'] | undefined;

	return (
		typeof value.token === 'string' &&
		(typeof value.owner === 'string' || value.owner === undefined) &&
		typeof value.timeout === 'string' &&
		typeof value.root === 'string' &&
		typeof value.expiresAt === 'number' &&
		Number.isFinite(value.expiresAt) &&
		LOCK_SCOPES.includes(scope as LockDetails['scope']) &&
		LOCK_DEPTHS.includes(depth as LockDetails['depth'])
	);
}

function isDeadProperty(value: unknown): value is DeadProperty {
	if (!isPlainObject(value)) {
		return false;
	}

	return (
		typeof value.namespaceURI === 'string' &&
		typeof value.localName === 'string' &&
		(value.prefix === null || typeof value.prefix === 'string') &&
		typeof value.valueXml === 'string'
	);
}

function parseDirectoryProps(value: unknown): DirectorySidecar['props'] | undefined {
	if (!isPlainObject(value)) {
		return undefined;
	}

	let props: DirectorySidecar['props'] = {};
	for (const [key, entry] of Object.entries(value)) {
		if (isDeadProperty(entry)) {
			props[key] = entry;
		}
	}

	return Object.keys(props).length === 0 ? undefined : props;
}

function parseDirectoryLocks(value: unknown): LockDetails[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}

	let locks: LockDetails[] = [];
	for (const entry of value) {
		if (isLockDetails(entry) && entry.expiresAt > Date.now()) {
			locks.push({
				token: entry.token,
				owner: entry.owner,
				scope: entry.scope,
				depth: entry.depth,
				timeout: entry.timeout,
				expiresAt: entry.expiresAt,
				root: entry.root,
			});
		}
	}

	return locks;
}

function buildResourceSidecar(
	parsed: Record<string, unknown>,
	props: DirectorySidecar['props'] | undefined,
	locks: LockDetails[] | undefined,
	uploaded: Date | undefined,
): ResourceSidecar | undefined {
	if (parsed.kind !== 'directory' && parsed.kind !== 'file') {
		return undefined;
	}

	let sidecar: ResourceSidecar = { kind: parsed.kind };
	if (props !== undefined) {
		sidecar.props = props;
	}
	if (locks !== undefined) {
		sidecar.locks = locks;
	}
	if (uploaded !== undefined) {
		sidecar.uploaded = uploaded;
	}
	return sidecar;
}

export function getSidecarKey(resourcePath: string, sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG): string {
	let sidecarPrefix = getSidecarPrefix(sidecarConfig);
	let normalized = normalizeResourcePath(resourcePath);
	let base = normalized === '' ? `${sidecarPrefix}/` : `${sidecarPrefix}/${normalized}`;
	return `${base}${DIRECTORY_SIDECAR_SUFFIX}`;
}

export const getDirectorySidecarKey = getSidecarKey;

export function isSidecarKey(key: string, sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG): boolean {
	let sidecarPrefix = getSidecarPrefix(sidecarConfig);
	return key.startsWith(`${sidecarPrefix}/`) && key.endsWith(DIRECTORY_SIDECAR_SUFFIX);
}

export const isDirectorySidecarKey = isSidecarKey;

function parseDirectoryUploaded(value: unknown): Date | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	let parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) {
		return undefined;
	}
	return new Date(parsed);
}

export function parseResourceSidecar(payload: string): ResourceSidecar | undefined {
	try {
		let parsed = JSON.parse(payload);
		if (!isPlainObject(parsed)) {
			return undefined;
		}
		let props = parseDirectoryProps(parsed.props);
		let locks = parseDirectoryLocks(parsed.locks);
		let uploaded = parseDirectoryUploaded(parsed.uploaded);
		return buildResourceSidecar(parsed, props, locks, uploaded);
	} catch {
		return undefined;
	}
}

export function parseDirectorySidecar(payload: string): DirectorySidecar | undefined {
	let sidecar = parseResourceSidecar(payload);
	return sidecar?.kind === 'directory' ? sidecar : undefined;
}

export function serializeResourceSidecar(sidecar: ResourceSidecar): string {
	let payload: Record<string, unknown> = { kind: sidecar.kind };
	if (sidecar.props !== undefined) {
		payload.props = sidecar.props;
	}
	if (sidecar.locks !== undefined) {
		payload.locks = sidecar.locks;
	}
	if (sidecar.uploaded !== undefined) {
		payload.uploaded = sidecar.uploaded.toISOString();
	}
	return JSON.stringify(payload);
}

export function serializeDirectorySidecar(sidecar: DirectorySidecar): string {
	return serializeResourceSidecar(sidecar);
}

export function parseInlineResourceSidecar(object: {
	customMetadata?: Record<string, string>;
}): ResourceSidecar | undefined {
	let payload = object.customMetadata?.[SIDECAR_INLINE_METADATA_KEY];
	return payload === undefined ? undefined : parseResourceSidecar(payload);
}

export async function putResourceSidecar(
	bucket: R2Bucket,
	sidecarKey: string,
	sidecar: ResourceSidecar,
	options?: R2PutOptions,
): Promise<R2Object | null> {
	let body = serializeResourceSidecar(sidecar);
	let inlinePayload = sidecarEncoder.encode(body).byteLength <= SIDECAR_INLINE_METADATA_MAX_BYTES ? body : undefined;
	let putOptions =
		inlinePayload === undefined
			? options
			: { ...options, customMetadata: { [SIDECAR_INLINE_METADATA_KEY]: inlinePayload } };
	return putOptions === undefined ? bucket.put(sidecarKey, body) : bucket.put(sidecarKey, body, putOptions);
}

export type ResourceSidecarState = {
	exists: boolean;
	sidecar: ResourceSidecar | undefined;
	etag: string | undefined;
	uploaded: Date | undefined;
};

export type DirectorySidecarState = Omit<ResourceSidecarState, 'sidecar'> & {
	sidecar: DirectorySidecar | undefined;
};

export type FileSidecarState = Omit<ResourceSidecarState, 'sidecar'> & {
	sidecar: FileSidecar | undefined;
};

export async function readResourceSidecarState(bucket: R2Bucket, sidecarKey: string): Promise<ResourceSidecarState> {
	return readSidecarThroughRequestCache(bucket, sidecarKey, async () => {
		let object = await bucket.get(sidecarKey);
		if (object === null) {
			return { exists: false, sidecar: undefined, etag: undefined, uploaded: undefined };
		}
		let sidecar = parseInlineResourceSidecar(object) ?? parseResourceSidecar(await object.text());
		return {
			exists: true,
			sidecar,
			etag: object.etag,
			uploaded: sidecar?.uploaded ?? object.uploaded,
		};
	});
}

export async function readDirectorySidecarState(bucket: R2Bucket, sidecarKey: string): Promise<DirectorySidecarState> {
	let state = await readResourceSidecarState(bucket, sidecarKey);
	if (state.exists && state.sidecar?.kind === 'file') {
		return { exists: false, sidecar: undefined, etag: undefined, uploaded: undefined };
	}
	return state as DirectorySidecarState;
}

export async function readFileSidecarState(bucket: R2Bucket, sidecarKey: string): Promise<FileSidecarState> {
	let state = await readResourceSidecarState(bucket, sidecarKey);
	if (!state.exists || state.sidecar?.kind !== 'file') {
		return { exists: false, sidecar: undefined, etag: undefined, uploaded: undefined };
	}
	return state as FileSidecarState;
}

async function updateResourceSidecar<T extends ResourceSidecar>(
	bucket: R2Bucket,
	sidecarKey: string,
	kind: T['kind'],
	update: (sidecar: T | undefined, exists: boolean) => T | Response,
	maxAttempts: number = 3,
): Promise<Response | null> {
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		let state = await readResourceSidecarState(bucket, sidecarKey);
		let sidecar = state.exists && state.sidecar?.kind === kind ? (state.sidecar as T) : undefined;
		let updated = update(sidecar, sidecar !== undefined);
		if (updated instanceof Response) {
			return updated;
		}
		let stored = await putResourceSidecar(
			bucket,
			sidecarKey,
			updated,
			state.exists && state.etag !== undefined
				? { onlyIf: { etagMatches: state.etag } }
				: // R2 的 put 条件失败返回 null；用 etagDoesNotMatch:'*' 把首次创建变成
					// create-if-absent，避免两个并发首次 LOCK/属性写都成功、后写覆盖先写。
					{ onlyIf: { etagDoesNotMatch: '*' } },
		);
		if (stored !== null) {
			return null;
		}
	}
	return new Response('Conflict', { status: 409 });
}

export async function updateDirectorySidecar(
	bucket: R2Bucket,
	sidecarKey: string,
	update: (sidecar: DirectorySidecar | undefined, exists: boolean) => DirectorySidecar | Response,
	maxAttempts: number = 3,
): Promise<Response | null> {
	return updateResourceSidecar(bucket, sidecarKey, 'directory', update, maxAttempts);
}

export async function updateFileSidecar(
	bucket: R2Bucket,
	sidecarKey: string,
	update: (sidecar: FileSidecar | undefined, exists: boolean) => FileSidecar | Response,
	maxAttempts: number = 3,
): Promise<Response | null> {
	return updateResourceSidecar(bucket, sidecarKey, 'file', update, maxAttempts);
}

function readDeadPropertiesFromMetadata(
	metadata: Record<string, string> | undefined,
): DirectorySidecar['props'] | undefined {
	if (metadata === undefined) {
		return undefined;
	}
	let props: DirectorySidecar['props'] = {};
	for (const [key, value] of Object.entries(metadata)) {
		if (!key.startsWith(DEAD_PROPERTY_PREFIX)) {
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			continue;
		}
		if (isDeadProperty(parsed)) {
			props[key] = parsed;
		}
	}
	return Object.keys(props).length > 0 ? props : undefined;
}

export function readLegacyDirectoryMarker(
	metadata: Record<string, string> | undefined,
): LegacyDirectoryMarker | undefined {
	if (metadata === undefined || metadata.resourcetype !== '<collection />') {
		return undefined;
	}

	let props = readDeadPropertiesFromMetadata(metadata);
	let locks = getLockDetails(metadata);

	return {
		props,
		locks: locks.length > 0 ? locks : undefined,
	};
}

export function readLegacyFileSidecar(metadata: Record<string, string> | undefined): FileSidecar {
	let props = readDeadPropertiesFromMetadata(metadata);
	let locks = getLockDetails(metadata);
	return {
		kind: 'file',
		...(props === undefined ? {} : { props }),
		...(locks.length === 0 ? {} : { locks }),
	};
}

export function stripFileMetadata(customMetadata: Record<string, string> | undefined): Record<string, string> {
	let metadata = stripLockMetadata(customMetadata);
	for (const key of Object.keys(metadata)) {
		if (key.startsWith(DEAD_PROPERTY_PREFIX)) {
			delete metadata[key];
		}
	}
	return metadata;
}

export function mergeFileMetadata(
	baseMetadata: Record<string, string> | undefined,
	sidecar: FileSidecar,
): Record<string, string> {
	let metadata = stripFileMetadata(baseMetadata);
	if (sidecar.props !== undefined) {
		for (const [key, property] of Object.entries(sidecar.props)) {
			metadata[key] = JSON.stringify(property);
		}
	}
	if (sidecar.locks !== undefined) {
		metadata = withLockMetadata(metadata, sidecar.locks);
	}
	return metadata;
}

export function coalesceDirectoryMetadata(
	sidecar: DirectorySidecar | undefined,
	legacy: LegacyDirectoryMarker | undefined,
): DirectorySidecar | undefined {
	if (sidecar !== undefined) {
		return sidecar;
	}
	if (legacy === undefined) {
		return undefined;
	}
	return {
		kind: 'directory',
		props: legacy.props,
		locks: legacy.locks ?? [],
	};
}

export function legacyMarkerToSidecar(legacy: LegacyDirectoryMarker): DirectorySidecar {
	return {
		kind: 'directory',
		...(legacy.props === undefined ? {} : { props: legacy.props }),
		...(legacy.locks === undefined ? {} : { locks: legacy.locks }),
	};
}

function hasSameDirectoryProps(
	left: DirectorySidecar['props'] | undefined,
	right: DirectorySidecar['props'] | undefined,
): boolean {
	let leftProps = left ?? {};
	let rightProps = right ?? {};
	let leftKeys = Object.keys(leftProps);
	if (leftKeys.length !== Object.keys(rightProps).length) {
		return false;
	}

	return leftKeys.every((key) => {
		let rightProperty = rightProps[key];
		if (rightProperty === undefined) {
			return false;
		}
		let leftProperty = leftProps[key];
		return (
			leftProperty.namespaceURI === rightProperty.namespaceURI &&
			leftProperty.localName === rightProperty.localName &&
			leftProperty.prefix === rightProperty.prefix &&
			leftProperty.valueXml === rightProperty.valueXml
		);
	});
}

function hasSameDirectoryLocks(left: LockDetails[] | undefined, right: LockDetails[] | undefined): boolean {
	let leftLocks = left ?? [];
	let rightLocks = right ?? [];
	if (leftLocks.length !== rightLocks.length) {
		return false;
	}

	return leftLocks.every((leftLock, index) => {
		let rightLock = rightLocks[index];
		return (
			leftLock.token === rightLock.token &&
			leftLock.owner === rightLock.owner &&
			leftLock.scope === rightLock.scope &&
			leftLock.depth === rightLock.depth &&
			leftLock.timeout === rightLock.timeout &&
			leftLock.expiresAt === rightLock.expiresAt &&
			leftLock.root === rightLock.root
		);
	});
}

function hasSameDirectoryState(left: DirectorySidecar, right: DirectorySidecar): boolean {
	return hasSameDirectoryProps(left.props, right.props) && hasSameDirectoryLocks(left.locks, right.locks);
}

export function getLegacyDirectoryMigrationPlan(
	existingSidecar: DirectorySidecar | undefined,
	legacy: LegacyDirectoryMarker,
):
	| { action: 'write-sidecar'; sidecar: DirectorySidecar }
	| { action: 'delete-legacy-marker' }
	| { action: 'conflict' } {
	let migrated = legacyMarkerToSidecar(legacy);
	return existingSidecar === undefined
		? { action: 'write-sidecar', sidecar: migrated }
		: hasSameDirectoryState(existingSidecar, migrated)
			? { action: 'delete-legacy-marker' }
			: { action: 'conflict' };
}

export function stripDirectoryLocks(sidecar: DirectorySidecar): DirectorySidecar {
	if (sidecar.locks === undefined || sidecar.locks.length === 0) {
		return sidecar;
	}
	return sidecar.props === undefined ? { kind: 'directory' } : { kind: 'directory', props: sidecar.props };
}

export function stripSidecarLocks(sidecar: ResourceSidecar): ResourceSidecar {
	if (sidecar.locks === undefined || sidecar.locks.length === 0) {
		return sidecar;
	}
	let stripped: ResourceSidecar = { kind: sidecar.kind };
	if (sidecar.props !== undefined) {
		stripped.props = sidecar.props;
	}
	return stripped;
}
