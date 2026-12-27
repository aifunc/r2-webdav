import {
	DEFAULT_LOCK_TIMEOUT,
	LOCK_METADATA_KEYS,
	LOCK_RECORDS_METADATA_KEY,
	MAX_LOCK_TIMEOUT,
	MUTATION_GUARD_LEASE_MS,
	VALID_LOCK_DEPTHS,
} from '../shared/constants';
import { DEFAULT_SIDECAR_CONFIG, getSidecarPrefix } from '../shared/sidecar';
import { sidecarResourcePath } from '../shared/sidecar-format.js';
import { getSidecarKey, parseInlineResourceSidecar, readResourceSidecarState } from './directories';
import {
	decodeResourcePath,
	getAncestorPaths,
	getCollectionPrefix,
	getResourceHref,
	isCollectionObject,
	isReservedWebdavNamespace,
	makeResourcePath,
} from './path';
import {
	type DeleteScan,
	FILE_REMOVED_SUFFIX,
	listAll,
	type MoveSourceListing,
	PENDING_MOVE_SUFFIX,
	probeFileRemoval,
	runBoundedTasks,
} from './storage';
import type { ResourceSidecarState } from './directories';
import type { LockDetails, ResourceSidecar, SidecarConfig } from '../shared/types';

const LOCK_FAILURE_RESPONSES = {
	locked: { body: 'Locked', status: 423 },
	preconditionFailed: { body: 'Precondition Failed', status: 412 },
} as const;
const LEGACY_LOCK_METADATA_KEYS = {
	token: 'lock_token',
	owner: 'lock_owner',
	scope: 'lock_scope',
	depth: 'lock_depth',
	timeout: 'lock_timeout',
	expiresAt: 'lock_expires_at',
	root: 'lock_root',
} as const;
const TIMEOUT_PARSERS = [
	(value: string, now: number): { timeout: string; expiresAt: number } | null =>
		value.toLowerCase() === 'infinite'
			? {
					timeout: `Second-${MAX_LOCK_TIMEOUT}`,
					expiresAt: now + MAX_LOCK_TIMEOUT * 1000,
				}
			: null,
	(value: string, now: number): { timeout: string; expiresAt: number } | null => {
		let seconds = Number(value.match(/^Second-(\d+)$/i)?.[1] ?? NaN);
		if (!Number.isFinite(seconds) || seconds <= 0) {
			return null;
		}

		seconds = Math.min(seconds, MAX_LOCK_TIMEOUT);
		return {
			timeout: `Second-${seconds}`,
			expiresAt: now + seconds * 1000,
		};
	},
];

export function determineLockDepth(
	resourceType: string | undefined,
	depthHeader: (typeof VALID_LOCK_DEPTHS)[number] | null,
): LockDetails['depth'] {
	if (resourceType === '<collection />') {
		return depthHeader ?? 'infinity';
	}
	return depthHeader === 'infinity' ? 'infinity' : '0';
}

export function normalizeLockToken(lockToken: string): string {
	return lockToken
		.trim()
		.replace(/^<|>$/g, '')
		.replace(/^(?:urn:uuid:|opaquelocktoken:)/, '');
}

function getDefaultTimeout(): { timeout: string; expiresAt: number } {
	return {
		timeout: `Second-${DEFAULT_LOCK_TIMEOUT}`,
		expiresAt: Date.now() + DEFAULT_LOCK_TIMEOUT * 1000,
	};
}

function createLockFailureResponse(type: keyof typeof LOCK_FAILURE_RESPONSES): Response {
	let response = LOCK_FAILURE_RESPONSES[type];
	return new Response(response.body, { status: response.status });
}

function normalizeLockScope(scope: LockDetails['scope'] | undefined): LockDetails['scope'] {
	return scope === 'shared' ? 'shared' : 'exclusive';
}

function normalizeLockDepth(depth: LockDetails['depth'] | undefined): LockDetails['depth'] {
	return depth === 'infinity' ? 'infinity' : '0';
}

function normalizeStoredLockDetails(lockDetails: Partial<LockDetails> & Pick<LockDetails, 'token'>): LockDetails[] {
	let normalized = normalizeLockDetails(lockDetails);
	return normalized === null ? [] : [normalized];
}

function normalizeLockDetails(lockDetails: Partial<LockDetails> & Pick<LockDetails, 'token'>): LockDetails | null {
	let defaultTimeout = getDefaultTimeout();
	let expiresAt = Number(lockDetails.expiresAt ?? 0);
	if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
		expiresAt = defaultTimeout.expiresAt;
	}
	if (expiresAt <= Date.now()) {
		return null;
	}

	return {
		token: lockDetails.token,
		owner: lockDetails.owner,
		scope: normalizeLockScope(lockDetails.scope),
		depth: normalizeLockDepth(lockDetails.depth),
		timeout: lockDetails.timeout ?? defaultTimeout.timeout,
		expiresAt,
		root: lockDetails.root ?? '/',
	};
}

function scopedLocks(resourcePath: string, state: LockState): LockDetails[] {
	return state.resourcePath === resourcePath ? state.locks : state.locks.filter((lock) => lock.depth === 'infinity');
}

export function getLockDetails(customMetadata: Record<string, string> | undefined): LockDetails[] {
	let records = customMetadata?.[LOCK_RECORDS_METADATA_KEY];
	if (records !== undefined) {
		try {
			let parsed = JSON.parse(records);
			if (Array.isArray(parsed)) {
				return parsed.flatMap((lockDetails) => {
					if (lockDetails && typeof lockDetails === 'object' && typeof lockDetails.token === 'string') {
						return normalizeStoredLockDetails(lockDetails as Partial<LockDetails> & Pick<LockDetails, 'token'>);
					}
					return [];
				});
			}
		} catch {}
	}

	let token = customMetadata?.[LEGACY_LOCK_METADATA_KEYS.token];
	if (token === undefined) {
		return [];
	}

	return normalizeStoredLockDetails({
		token,
		owner: customMetadata?.[LEGACY_LOCK_METADATA_KEYS.owner],
		scope: customMetadata?.[LEGACY_LOCK_METADATA_KEYS.scope] as LockDetails['scope'] | undefined,
		depth: customMetadata?.[LEGACY_LOCK_METADATA_KEYS.depth] as LockDetails['depth'] | undefined,
		timeout: customMetadata?.[LEGACY_LOCK_METADATA_KEYS.timeout] ?? `Second-${DEFAULT_LOCK_TIMEOUT}`,
		expiresAt: Number(customMetadata?.[LEGACY_LOCK_METADATA_KEYS.expiresAt] ?? 0),
		root: customMetadata?.[LEGACY_LOCK_METADATA_KEYS.root] ?? '/',
	});
}

function hasWritePermission(locks: LockDetails[], tokens: string[]): boolean {
	return (
		locks.some((lock) => tokens.includes(lock.token)) &&
		locks.every((lock) => lock.scope !== 'exclusive' || tokens.includes(lock.token))
	);
}

export function hasLockScopeConflict(lockDetails: LockDetails[], requestedScope: LockDetails['scope']): boolean {
	if (requestedScope === 'exclusive') {
		return lockDetails.length > 0;
	}
	return lockDetails.some((lockDetail) => lockDetail.scope === 'exclusive');
}

function readMatchingSidecarLocks(
	resource: R2Object | null,
	state: ResourceSidecarState,
): { exists: boolean; locks: LockDetails[] } {
	if (!state.exists) {
		return { exists: false, locks: [] };
	}
	let expectedKind = resource !== null && !isCollectionObject(resource) ? 'file' : 'directory';
	if (state.sidecar === undefined) {
		return expectedKind === 'directory' ? { exists: true, locks: [] } : { exists: false, locks: [] };
	}
	if (state.sidecar.kind !== expectedKind) {
		return { exists: false, locks: [] };
	}
	return { exists: true, locks: state.sidecar.locks ?? [] };
}

interface LockState {
	resourcePath: string;
	resource: R2Object | null;
	locks: LockDetails[];
	sidecarKey: string | null;
	sidecarExists: boolean;
}

export async function readLockState(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	asAncestor = false,
): Promise<LockState> {
	let sidecarKey = getSidecarKey(resourcePath, sidecarConfig);
	let [resource, sidecarState] = await Promise.all([
		resourcePath === '' ? null : bucket.head(resourcePath),
		readResourceSidecarState(bucket, sidecarKey),
	]);
	// 祖先只能是集合。同名文件既不能遮住目录锁，也不能把自己的锁或 ETag 传给子路径。
	if (asAncestor && !isCollectionObject(resource)) resource = null;
	let effectiveSidecar = readMatchingSidecarLocks(resource, sidecarState);
	return {
		resourcePath,
		resource,
		locks: effectiveSidecar.exists ? effectiveSidecar.locks : getLockDetails(resource?.customMetadata),
		sidecarKey: effectiveSidecar.exists ? sidecarKey : null,
		sidecarExists: effectiveSidecar.exists,
	};
}

export function upsertLockDetails(
	currentLocks: LockDetails[],
	lockDetails: LockDetails,
	existingLock: LockDetails | undefined,
): LockDetails[] | null {
	if (existingLock === undefined) {
		return [...currentLocks, lockDetails];
	}
	// 条件写冲突重试时必须依据本轮读取的锁，不能把已解锁或过期的令牌当成刷新成功。
	let index = currentLocks.findIndex((lock) => lock.token === existingLock.token && lock.expiresAt > Date.now());
	if (index === -1) return null;
	let updated = currentLocks.slice();
	let { root, timeout, expiresAt } = lockDetails;
	updated[index] = { ...currentLocks[index], root, timeout, expiresAt };
	return updated;
}

export function stripLockMetadata(customMetadata: Record<string, string> | undefined): Record<string, string> {
	let metadata = customMetadata ? { ...customMetadata } : {};
	for (const key of LOCK_METADATA_KEYS) {
		delete metadata[key];
	}
	return metadata;
}

export function withLockMetadata(
	customMetadata: Record<string, string> | undefined,
	lockDetails: LockDetails | LockDetails[],
): Record<string, string> {
	let lockDetailList = Array.isArray(lockDetails) ? lockDetails : [lockDetails];
	if (lockDetailList.length === 0) {
		return stripLockMetadata(customMetadata);
	}
	return {
		...stripLockMetadata(customMetadata),
		[LOCK_RECORDS_METADATA_KEY]: JSON.stringify(lockDetailList),
	};
}

export function getPreservedCustomMetadata(customMetadata: Record<string, string> | undefined): Record<string, string> {
	let lockDetails = getLockDetails(customMetadata);
	if (lockDetails.length === 0) {
		return stripLockMetadata(customMetadata);
	}
	return withLockMetadata(customMetadata, lockDetails);
}

export function rewriteLockRoots(
	customMetadata: Record<string, string> | undefined,
	targetKey: string,
	isCollection: boolean,
): Record<string, string> {
	let lockDetails = getLockDetails(customMetadata).map((lockDetail) => ({
		...lockDetail,
		root: getResourceHref(targetKey, isCollection),
	}));
	return withLockMetadata(customMetadata, lockDetails);
}

export function parseTimeout(timeoutHeader: string | null): { timeout: string; expiresAt: number } {
	if (timeoutHeader === null) {
		return getDefaultTimeout();
	}

	let now = Date.now();
	for (const item of timeoutHeader.split(',').map((value) => value.trim())) {
		for (const parseTimeoutValue of TIMEOUT_PARSERS) {
			let parsedTimeout = parseTimeoutValue(item, now);
			if (parsedTimeout !== null) {
				return parsedTimeout;
			}
		}
	}

	return getDefaultTimeout();
}

function getDirectRequestLockTokens(request: Request): string[] {
	let directLockToken = request.headers.get('Lock-Token');
	return directLockToken ? [normalizeLockToken(directLockToken)] : [];
}

type IfHeaderStateCondition = {
	kind: 'token' | 'etag';
	negated: boolean;
	value: string;
};

type IfHeaderConditionList = {
	conditions: IfHeaderStateCondition[];
	tagPath: string | null;
};

function skipWhitespace(value: string, index: number): number {
	while (index < value.length && /\s/u.test(value[index])) {
		index++;
	}
	return index;
}

function readBracketedValue(
	value: string,
	index: number,
	open: string,
	close: string,
): { nextIndex: number; value: string } | null {
	if (value[index] !== open) {
		return null;
	}

	let nextIndex = value.indexOf(close, index + 1);
	if (nextIndex === -1) {
		return null;
	}

	return {
		nextIndex: nextIndex + 1,
		value: value.slice(index + 1, nextIndex),
	};
}

function parseIfHeaderTagPath(tagValue: string, requestUrl: string): string | null {
	try {
		let taggedUrl = new URL(tagValue, requestUrl);
		if (taggedUrl.origin !== new URL(requestUrl).origin) {
			return null;
		}
		return decodeResourcePath(taggedUrl.pathname);
	} catch {
		return null;
	}
}

function parseIfHeader(ifHeader: string | null, requestUrl: string): IfHeaderConditionList[] | null {
	let value = ifHeader?.trim() ?? '';
	if (value === '') {
		return [];
	}

	let conditionLists: IfHeaderConditionList[] = [];
	let index = 0;
	while (index < value.length) {
		index = skipWhitespace(value, index);
		if (index >= value.length) {
			return conditionLists;
		}

		let tagPath: string | null = null;
		if (value[index] === '<') {
			let taggedResource = readBracketedValue(value, index, '<', '>');
			if (taggedResource === null) {
				return null;
			}
			tagPath = parseIfHeaderTagPath(taggedResource.value, requestUrl);
			if (tagPath === null) {
				return null;
			}
			index = skipWhitespace(value, taggedResource.nextIndex);
		}

		let sawConditionList = false;
		while (value[index] === '(') {
			sawConditionList = true;
			index++;
			let conditions: IfHeaderStateCondition[] = [];

			for (;;) {
				index = skipWhitespace(value, index);
				if (index >= value.length) {
					return null;
				}
				if (value[index] === ')') {
					if (conditions.length === 0) {
						return null;
					}
					index++;
					break;
				}

				let negated = false;
				if (value.slice(index, index + 3).toLowerCase() === 'not' && /\s/u.test(value[index + 3] ?? '')) {
					negated = true;
					index = skipWhitespace(value, index + 3);
				}

				let token = readBracketedValue(value, index, '<', '>');
				if (token !== null) {
					conditions.push({ kind: 'token', negated, value: token.value });
					index = token.nextIndex;
					continue;
				}

				let etag = readBracketedValue(value, index, '[', ']');
				if (etag !== null) {
					conditions.push({ kind: 'etag', negated, value: etag.value });
					index = etag.nextIndex;
					continue;
				}

				return null;
			}

			conditionLists.push({ conditions, tagPath });
			index = skipWhitespace(value, index);
		}

		if (!sawConditionList) {
			return null;
		}
	}

	return conditionLists;
}

function getEntityTags(resource: R2Object | null): string[] {
	let etag = resource?.httpEtag ?? (resource ? `"${resource.etag}"` : undefined);
	return etag === undefined ? [] : [etag];
}

function matchConditionsBeforeLockCheck(conditions: IfHeaderStateCondition[], resource: R2Object | null): boolean {
	let entityTags = getEntityTags(resource);
	return conditions.every((condition) => {
		if (condition.kind === 'etag') {
			return condition.negated ? !entityTags.includes(condition.value) : entityTags.includes(condition.value);
		}
		// RFC 4918 §10.4.8: DAV:no-lock never matches, even on an unlocked resource.
		return condition.value.toLowerCase() !== 'dav:no-lock' || condition.negated;
	});
}

// 每组条件只属于标记的 URI；未标记的组始终属于原始请求路径（包括 COPY/MOVE）。
type IfConditions = Map<string, IfHeaderStateCondition[][]>;

function requestConditions(request: Request): IfConditions | null {
	let lists = parseIfHeader(request.headers.get('If'), request.url);
	if (!lists) return null;
	let groups: IfConditions = new Map();
	for (let { tagPath, conditions } of lists) {
		if (conditions.some((c) => c.kind === 'token' && c.negated && c.value.toLowerCase() !== 'dav:no-lock')) return null;
		let path = tagPath ?? makeResourcePath(request);
		let alternatives = groups.get(path);
		if (alternatives) alternatives.push(conditions);
		else groups.set(path, [conditions]);
	}
	return groups;
}

// 同一 URI 的备选列表是 OR；不能拼接不同列表的 ETag 和令牌来满足条件。
function matchingTokens(
	lists: IfHeaderStateCondition[][],
	resource: R2Object | null,
	locks: LockDetails[],
	onEtagChecked?: (etag: string | null) => void,
): string[] | null {
	let matched: string[] | null = null;
	for (let conditions of lists) {
		if (!matchConditionsBeforeLockCheck(conditions, resource)) continue;
		let tokens = conditions.filter((c) => c.kind === 'token' && !c.negated).map((c) => normalizeLockToken(c.value));
		if (tokens.every((token) => locks.some((lock) => lock.token === token))) {
			matched ??= [];
			matched.push(...tokens);
			// 只有整组匹配（含锁令牌）才绑定版本；null 表示检查时对象不存在。
			if (onEtagChecked && conditions.some((c) => c.kind === 'etag')) {
				onEtagChecked(resource?.etag ?? null);
				onEtagChecked = undefined;
			}
		}
	}
	return matched;
}

export async function readLockChain(
	bucket: R2Bucket,
	path: string,
	config: SidecarConfig,
	ancestorsOnly = false,
): Promise<LockState[]> {
	let paths = getAncestorPaths(path);
	if (ancestorsOnly) paths.shift();
	let chain: LockState[] = new Array(paths.length);
	// 每层最多并发一个 HEAD 和一个 GET。三路按完成顺序补位，结果仍从自身向根排列。
	let result = await runBoundedTasks(paths, 3, async (candidate, index) => {
		chain[index] = await readLockState(bucket, candidate, config, candidate !== path);
		return true;
	});
	if (result.failed) throw result.error;
	return chain;
}

function locksAt(chain: LockState[], index: number): LockDetails[] {
	let path = chain[index].resourcePath;
	return chain.slice(index).flatMap((state) => scopedLocks(path, state));
}

function submittedTokens(
	groups: IfConditions,
	chain: LockState[],
	onEtagChecked?: (etag: string | null) => void,
): string[] | Response {
	let submitted: string[] = [];
	for (let [index, state] of chain.entries()) {
		let lists = groups.get(state.resourcePath);
		if (!lists) continue;
		let locks = locksAt(chain, index);
		let tokens = matchingTokens(lists, state.resource, locks, index === 0 ? onEtagChecked : undefined);
		if (!tokens) {
			let missingLock = locks.length > 0 && lists.some((list) => matchConditionsBeforeLockCheck(list, state.resource));
			return createLockFailureResponse(missingLock ? 'locked' : 'preconditionFailed');
		}
		submitted.push(...tokens);
	}
	return submitted;
}

// 请求链之外的 ETag 条件仍然有效，但不能把这些 URI 的令牌当作当前路径的写权限。
async function checkOtherConditions(
	groups: IfConditions,
	chain: LockState[],
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig,
): Promise<boolean> {
	let copySource = request.method === 'COPY' ? makeResourcePath(request) : null;
	for (let [path, lists] of groups) {
		if (chain.some((state) => state.resourcePath === path)) continue;
		if (isReservedWebdavNamespace(path, sidecarConfig)) return false;
		// COPY 仅读源；仅在明确提交源令牌时读取源锁，不要求持有源写锁。
		if (path === copySource && lists.some((list) => list.some((c) => c.kind === 'token' && !c.negated))) {
			let source = await readLockChain(bucket, path, sidecarConfig);
			if (!matchingTokens(lists, source[0].resource, locksAt(source, 0))) return false;
			continue;
		}
		// 目标、父集合及递归删除的后代分别在自己的权限检查中验证令牌。
		if (lists.some((list) => list.every((c) => c.kind === 'token') && matchConditionsBeforeLockCheck(list, null)))
			continue;
		let object = path ? await bucket.head(path) : null;
		if (!lists.some((list) => matchConditionsBeforeLockCheck(list, object))) return false;
	}
	return true;
}

// 仅记录实际迁移的锁，不包括源路径从祖先继承的锁。任一排他锁都比共享锁限制更严。
function recordMoveLocks(source: MoveSourceListing, locks: LockDetails[]): void {
	if (!locks.length || source.lockScope === 'exclusive') return;
	source.lockScope = locks.some((lock) => lock.scope === 'exclusive') ? 'exclusive' : 'shared';
}

export async function assertLockPermission(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	options: {
		acquire?: LockDetails['scope'];
		membership?: 'ifMissing' | 'always';
		onEtagChecked?: (etag: string | null) => void;
		moveSource?: MoveSourceListing;
		incomingLockScope?: LockDetails['scope'];
	} = {},
): Promise<Response | null> {
	let groups = requestConditions(request);
	if (!groups) return createLockFailureResponse('preconditionFailed');
	let chain = await readLockChain(bucket, resourcePath, sidecarConfig);
	let submitted =
		request.headers.has('Lock-Token') && resourcePath === makeResourcePath(request)
			? getDirectRequestLockTokens(request)
			: [];
	if (groups.size) {
		if (!(await checkOtherConditions(groups, chain, request, bucket, sidecarConfig))) {
			return createLockFailureResponse('preconditionFailed');
		}
		let tokens = submittedTokens(groups, chain, options.onEtagChecked);
		if (tokens instanceof Response) return tokens;
		submitted.push(...tokens);
	}
	// Depth: 0 锁保护集合的直接成员关系，不覆盖已有子文件的正文或更深层的成员。
	let changesMembership = options.membership === 'always' || (options.membership === 'ifMissing' && !chain[0].resource);
	// 同一资源上的共享锁只需一把；变更成员时，父集合本身还需独立授权。
	for (let index of changesMembership && resourcePath ? [0, 1] : [0]) {
		let locks = locksAt(chain, index);
		if (!locks.length) continue;
		if (index === 0 && options.acquire) {
			if (hasLockScopeConflict(locks, options.acquire)) return createLockFailureResponse('locked');
		} else if (!hasWritePermission(locks, submitted)) {
			return createLockFailureResponse('locked');
		}
	}

	if (options.moveSource) recordMoveLocks(options.moveSource, chain[0].locks);
	// 合法令牌只授权变更，不允许叠加不兼容的锁。会被覆盖的目标自身不属于祖先。
	if (options.incomingLockScope) {
		for (let ancestor of chain.slice(1)) {
			if (hasLockScopeConflict(scopedLocks(resourcePath, ancestor), options.incomingLockScope)) {
				return createLockFailureResponse('locked');
			}
		}
	}
	return null;
}

function createLockScanReader(bucket: R2Bucket, config: SidecarConfig, forMove = false) {
	// 扫描不写请求缓存。仅当实体带旧锁时，两轮枚举会用到同一 sidecar；只有 MOVE 还需传输属性。
	let mixed = new Map<string, ResourceSidecar | undefined>();
	return {
		async legacyLocks(object: R2Object) {
			let locks = getLockDetails(object.customMetadata);
			if (!locks.length) return locks;
			let key = getSidecarKey(object.key, config);
			let state = await readResourceSidecarState(bucket, key, { cache: false });
			if (state.exists) {
				let { sidecar } = state;
				mixed.set(key, forMove || !sidecar ? sidecar : { kind: sidecar.kind, locks: sidecar.locks });
			}
			return readMatchingSidecarLocks(object, state).exists ? [] : locks;
		},
		async sidecar(object: R2Object) {
			let inline = parseInlineResourceSidecar(object);
			if (mixed.has(object.key)) {
				let sidecar = mixed.get(object.key);
				mixed.delete(object.key);
				return inline ?? sidecar;
			}
			return inline ?? (await readResourceSidecarState(bucket, object.key, { cache: false })).sidecar;
		},
	};
}

export async function assertNoDescendantLockConflicts(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	requestedScope: LockDetails['scope'] = 'exclusive',
): Promise<Response | null> {
	let prefix = getCollectionPrefix(resourcePath);
	let reader = createLockScanReader(bucket, sidecarConfig);
	for await (let descendant of listAll(bucket, prefix, true, ['customMetadata'])) {
		if (descendant.key === resourcePath || isReservedWebdavNamespace(descendant.key, sidecarConfig)) {
			continue;
		}
		let lockDetails = await reader.legacyLocks(descendant);
		if (lockDetails.some((lock) => requestedScope === 'exclusive' || lock.scope === 'exclusive')) {
			return createLockFailureResponse('locked');
		}
	}

	let reserved = getSidecarPrefix(sidecarConfig);
	let sidecarPrefix = `${reserved}/${prefix}`;
	for await (let object of listAll(bucket, sidecarPrefix, true, ['customMetadata'])) {
		let path = sidecarResourcePath(object.key, reserved);
		if (path === null || path === resourcePath) continue;
		let sidecar = await reader.sidecar(object);
		if ((sidecar?.locks ?? []).some((lock) => requestedScope === 'exclusive' || lock.scope === 'exclusive')) {
			return createLockFailureResponse('locked');
		}
	}

	return null;
}

export async function assertRecursiveDeletePermission(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	{
		moveSource,
		overwriteKeys,
		onDescendant,
	}: {
		moveSource?: MoveSourceListing;
		overwriteKeys?: Set<string>;
		onDescendant?: (key: string) => void;
	} = {},
): Promise<Response | DeleteScan> {
	// 覆盖前已检查目标及父集合，递归扫描仅补查后代，不重建请求。
	if (!overwriteKeys) {
		let lockResponse = await assertLockPermission(request, bucket, resourcePath, sidecarConfig, {
			membership: 'always',
			moveSource,
		});
		if (lockResponse !== null) return lockResponse;
	}
	let groups = requestConditions(request);
	if (!groups) return createLockFailureResponse('preconditionFailed');

	let requestResource = resourcePath === '' ? null : await bucket.head(resourcePath);
	let reserved = getSidecarPrefix(sidecarConfig);
	let sidecarPath = `${reserved}/${resourcePath}`;
	// 单文件删除或移走不会改动同名目录。只探测其存在和本路径屏障，不跳过覆盖目标的检查。
	if (!overwriteKeys && requestResource && !isCollectionObject(requestResource)) {
		return probeFileRemoval(bucket, resourcePath, sidecarConfig, moveSource);
	}

	// 只对自身有锁的后代补查继承锁；各 URI 的 If 条件及父集合的成员授权仍分别验证。
	let checkDescendantLocks = async (path: string, local: LockDetails[], resource?: R2Object) => {
		let lists = groups.get(path);
		if (!lists) return createLockFailureResponse('locked');
		let ancestors = await readLockChain(bucket, path, sidecarConfig, true);
		let effective = local.concat(ancestors.flatMap((state) => scopedLocks(path, state)));
		let tokens = matchingTokens(lists, resource ?? (await bucket.head(path)), effective);
		if (!tokens || !hasWritePermission(effective, tokens)) return createLockFailureResponse('locked');
		if (moveSource) recordMoveLocks(moveSource, local);
		return null;
	};
	let hasDescendants = false;
	let revealedCollection = false;
	let prefix = getCollectionPrefix(resourcePath);
	let reader = createLockScanReader(bucket, sidecarConfig, !!moveSource);
	let include: R2ListOptions['include'] = moveSource ? ['httpMetadata', 'customMetadata'] : ['customMetadata'];
	for await (let descendant of listAll(bucket, prefix, true, include)) {
		if (isReservedWebdavNamespace(descendant.key, sidecarConfig)) continue;
		hasDescendants = true;
		moveSource?.objects.push(descendant);
		overwriteKeys?.add(descendant.key);
		onDescendant?.(descendant.key);
		let lockDetails = await reader.legacyLocks(descendant);
		if (lockDetails.length > 0) {
			let denied = await checkDescendantLocks(descendant.key, lockDetails, descendant);
			if (denied) return denied;
		}
	}

	for await (let object of listAll(bucket, resourcePath ? `${sidecarPath}/` : sidecarPath, true, ['customMetadata'])) {
		// 重放标记不是目录存在的证据。显式删除或移动目录时一并清理，不向目标复制。
		let removedPath = sidecarResourcePath(object.key, reserved, FILE_REMOVED_SUFFIX);
		if (removedPath !== null) {
			if (removedPath === resourcePath) revealedCollection = true;
			if (moveSource) (moveSource.replayKeys ??= []).push(object.key);
			onDescendant?.(object.key);
			continue;
		}
		if (sidecarResourcePath(object.key, reserved, PENDING_MOVE_SUFFIX) !== null) {
			if (moveSource) moveSource.pendingMove = true;
			if (overwriteKeys) return new Response('Conflict', { status: 409 });
		}
		let currentPath = sidecarResourcePath(object.key, reserved);
		if (currentPath === null) continue;
		hasDescendants = true;
		let sidecar = await reader.sidecar(object);
		moveSource?.sidecars.push({ resourcePath: currentPath, sidecarKey: object.key, sidecar });
		overwriteKeys?.add(object.key);
		onDescendant?.(object.key);
		let lockDetails = sidecar?.locks ?? [];
		if (lockDetails.length === 0) {
			continue;
		}

		let denied = await checkDescendantLocks(currentPath, lockDetails);
		if (denied) return denied;
	}

	return { hasDescendants, revealedCollection };
}

const LOCK_MUTATION_GUARD_RETRY_MS = 15;
const LOCK_MUTATION_GUARD_ATTEMPTS = 40;
const LOCK_MUTATION_GUARD_RENEW_MS = 30_000;
const GUARD_RPC_TIMEOUT_MS = 5_000;

type LockMutationGuardMode = 'shared' | 'exclusive';

interface LockMutationGuardEntry {
	token: string;
	expiresAt: number;
}

interface LockMutationGuardRecord {
	exclusive: LockMutationGuardEntry | null;
	shared: LockMutationGuardEntry[];
}

interface LockMutationGuardRequest {
	key: string;
	mode: LockMutationGuardMode;
}

interface LockMutationGuardPathRequest {
	path: string;
	mode: LockMutationGuardMode;
}

export interface LockMutationGuard {
	release(): Promise<void>;
	isLost(): boolean;
}

export type LockMutationGuardResult = LockMutationGuard | 'unavailable' | null;

export class LockMutationGuardLostError extends Error {
	constructor() {
		super('Mutation guard lease was lost');
	}
}

export function createGuardAwareBucket(bucket: R2Bucket, guard: LockMutationGuard): R2Bucket {
	return new Proxy(bucket, {
		get(target, property, receiver) {
			if (property === 'put' || property === 'delete') {
				return (...args: unknown[]): unknown => {
					if (guard.isLost()) {
						throw new LockMutationGuardLostError();
					}
					return (target[property] as (...values: unknown[]) => unknown).apply(target, args);
				};
			}
			let value = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
}

function emptyLockMutationGuardRecord(): LockMutationGuardRecord {
	return { exclusive: null, shared: [] };
}

function parseLockMutationGuardRecord(text: string): LockMutationGuardRecord {
	let now = Date.now();
	let parsed = JSON.parse(text) as {
		exclusive?: LockMutationGuardEntry | null;
		shared?: LockMutationGuardEntry[];
	};
	let exclusive = parsed.exclusive && parsed.exclusive.expiresAt > now ? parsed.exclusive : null;
	let shared = Array.isArray(parsed.shared) ? parsed.shared.filter((entry) => entry.expiresAt > now) : [];
	return { exclusive, shared };
}

async function getLockMutationGuardKey(sidecarConfig: SidecarConfig, resourcePath: string): Promise<string> {
	let digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(resourcePath));
	let hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
	return `${getSidecarPrefix(sidecarConfig)}/.lock-mutation-guards/${hash}`;
}

function waitForLockMutationGuard(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readLockMutationGuard(
	bucket: R2Bucket,
	key: string,
): Promise<{ current: R2ObjectBody | null; record: LockMutationGuardRecord }> {
	let current = await bucket.get(key);
	if (current === null) {
		return { current: null, record: emptyLockMutationGuardRecord() };
	}
	try {
		return { current, record: parseLockMutationGuardRecord(await current.text()) };
	} catch {
		return { current, record: emptyLockMutationGuardRecord() };
	}
}

async function putLockMutationGuard(
	bucket: R2Bucket,
	key: string,
	record: LockMutationGuardRecord,
	current: R2ObjectBody | null,
): Promise<R2Object | null> {
	return bucket.put(key, JSON.stringify(record), {
		onlyIf: current === null ? { etagDoesNotMatch: '*' } : { etagMatches: current.etag },
	});
}

async function tryAcquireLockMutationGuard(
	bucket: R2Bucket,
	request: LockMutationGuardRequest,
	token: string,
): Promise<R2Object | null> {
	let { current, record } = await readLockMutationGuard(bucket, request.key);
	let expiresAt = Date.now() + MUTATION_GUARD_LEASE_MS;

	if (request.mode === 'shared') {
		if (record.exclusive !== null) {
			return null;
		}
		record.shared.push({ token, expiresAt });
	} else {
		if (record.exclusive !== null || record.shared.length > 0) {
			return null;
		}
		record.exclusive = { token, expiresAt };
	}

	return putLockMutationGuard(bucket, request.key, record, current);
}

async function releaseLockMutationGuard(
	bucket: R2Bucket,
	request: LockMutationGuardRequest,
	token: string,
): Promise<void> {
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			let { current, record } = await readLockMutationGuard(bucket, request.key);
			if (current === null) {
				return;
			}

			if (request.mode === 'shared') {
				let shared = record.shared.filter((entry) => entry.token !== token);
				if (shared.length === record.shared.length) {
					return;
				}
				record.shared = shared;
			} else {
				if (record.exclusive?.token !== token) {
					return;
				}
				record.exclusive = null;
			}

			let released = await putLockMutationGuard(bucket, request.key, record, current);
			if (released !== null) {
				return;
			}
		} catch {}
		await waitForLockMutationGuard(LOCK_MUTATION_GUARD_RETRY_MS);
	}
}

function buildMutationGuardPathRequests(paths: string[], includeRoot: boolean): LockMutationGuardPathRequest[] {
	let modes = new Map<string, LockMutationGuardMode>();
	for (let resourcePath of paths) {
		for (let ancestor of getAncestorPaths(resourcePath)) {
			if (!includeRoot && ancestor === '') {
				continue;
			}
			if (ancestor !== resourcePath && !modes.has(ancestor)) {
				modes.set(ancestor, 'shared');
			}
		}
		modes.set(resourcePath, 'exclusive');
	}
	return [...modes].map(([path, mode]) => ({ path, mode }));
}

async function sendGuardRequest(
	stub: DurableObjectStub,
	action: 'acquire' | 'renew' | 'release',
	payload: { requests: LockMutationGuardPathRequest[] } | { token: string },
): Promise<{ status: number; token?: unknown } | null> {
	let deadline = Date.now() + GUARD_RPC_TIMEOUT_MS;
	let controller = new AbortController();
	let send = async () => {
		let response = await stub.fetch(`https://mutation-guard/${action}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
			signal: controller.signal,
		});
		if (controller.signal.aborted) return null;
		let status = response.status;
		if (action !== 'acquire' || status !== 200) return { status };
		let body = (await response.json()) as { token?: unknown } | null;
		return { status, token: body?.token };
	};
	let timer: ReturnType<typeof setTimeout>;
	// 申请与读取令牌共用一次超时；即使传输忽略 abort，所有守卫 RPC 也能有界结束。
	let timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => {
			resolve(null);
			controller.abort();
		}, GUARD_RPC_TIMEOUT_MS);
	});
	try {
		let response = await Promise.race([send(), timeout]);
		// 定时器可能晚于回包被调度，不能靠它单独判断是否已超时。
		return Date.now() >= deadline ? null : response;
	} catch {
		return null;
	} finally {
		clearTimeout(timer!);
	}
}

async function acquireDurableObjectMutationGuards(
	namespace: DurableObjectNamespace,
	paths: string[],
): Promise<LockMutationGuardResult> {
	let requests = buildMutationGuardPathRequests(paths, true);
	try {
		let stub = namespace.get(namespace.idFromName('global'));
		// 从发出请求起算，不能把 DO 回包耗时也当作有效租期。
		let expiresAt = Date.now() + MUTATION_GUARD_LEASE_MS;
		let response = await sendGuardRequest(stub, 'acquire', { requests });
		if (response?.status === 409) return null;
		let token = response?.token;
		if (typeof token !== 'string' || !token.trim()) return 'unavailable';
		let stopped = false;
		function isLost(): boolean {
			if (Date.now() >= expiresAt) stopped = true;
			return stopped;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		let renew = async (): Promise<boolean> => {
			for (let attempt = 0; attempt < 3 && !isLost(); attempt += 1) {
				let startedAt = Date.now();
				let status = (await sendGuardRequest(stub, 'renew', { token }))?.status;
				if (isLost() || status === 404) return false;
				if (status === 204) {
					expiresAt = startedAt + MUTATION_GUARD_LEASE_MS;
					return true;
				}
				if (attempt < 2 && !isLost()) await waitForLockMutationGuard(250);
			}
			return false;
		};
		let scheduleRenewal = (): void => {
			if (isLost()) {
				return;
			}
			timer = setTimeout(async () => {
				if (!(await renew())) {
					stopped = true;
					return;
				}
				scheduleRenewal();
			}, LOCK_MUTATION_GUARD_RENEW_MS);
			(timer as { unref?: () => void }).unref?.();
		};
		scheduleRenewal();

		return {
			isLost,
			async release(): Promise<void> {
				stopped = true;
				if (timer !== undefined) {
					clearTimeout(timer);
				}
				await sendGuardRequest(stub, 'release', { token });
			},
		};
	} catch {
		return 'unavailable';
	}
}

async function acquireLockMutationGuards(
	bucket: R2Bucket,
	paths: string[],
	sidecarConfig: SidecarConfig,
	mutationGuard?: DurableObjectNamespace,
): Promise<LockMutationGuardResult> {
	if (mutationGuard !== undefined) {
		return acquireDurableObjectMutationGuards(mutationGuard, paths);
	}
	let modes = new Map<string, LockMutationGuardMode>();

	for (let resourcePath of paths) {
		let ancestors = getAncestorPaths(resourcePath).filter((path) => path !== '');
		for (let ancestor of ancestors) {
			if (ancestor === resourcePath) {
				continue;
			}
			if (!modes.has(ancestor)) {
				modes.set(ancestor, 'shared');
			}
		}
		modes.set(resourcePath, 'exclusive');
	}

	let requests: LockMutationGuardRequest[] = [];
	for (let [path, mode] of modes) {
		requests.push({ key: await getLockMutationGuardKey(sidecarConfig, path), mode });
	}
	requests.sort((left, right) => left.key.localeCompare(right.key));

	let token = crypto.randomUUID();
	let acquired: LockMutationGuardRequest[] = [];
	let expiresAt = Date.now() + MUTATION_GUARD_LEASE_MS;
	for (let request of requests) {
		let stored: R2Object | null = null;
		for (let attempt = 0; attempt < LOCK_MUTATION_GUARD_ATTEMPTS; attempt += 1) {
			stored = await tryAcquireLockMutationGuard(bucket, request, token);
			if (stored !== null) {
				break;
			}
			await waitForLockMutationGuard(LOCK_MUTATION_GUARD_RETRY_MS);
		}
		if (stored === null) {
			for (let held of acquired.reverse()) {
				await releaseLockMutationGuard(bucket, held, token);
			}
			return null;
		}
		acquired.push(request);
	}

	return {
		isLost: () => Date.now() >= expiresAt,
		async release(): Promise<void> {
			expiresAt = 0;
			for (let request of acquired.reverse()) {
				await releaseLockMutationGuard(bucket, request, token);
			}
		},
	};
}

export async function acquireResourceMutationGuard(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	mutationGuard?: DurableObjectNamespace,
): Promise<LockMutationGuardResult> {
	return acquireLockMutationGuards(bucket, [resourcePath], sidecarConfig, mutationGuard);
}

export async function acquireResourceMutationGuards(
	bucket: R2Bucket,
	resourcePaths: string[],
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	mutationGuard?: DurableObjectNamespace,
): Promise<LockMutationGuardResult> {
	return acquireLockMutationGuards(bucket, [...new Set(resourcePaths)], sidecarConfig, mutationGuard);
}

export async function findMatchingLock(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<(LockState & { lockDetails: LockDetails }) | null> {
	// UNLOCK 的 If 可以另带其他共享锁的条件，只有 Lock-Token 指定要移除的锁。
	let direct = getDirectRequestLockTokens(request);
	let groups = request.method === 'UNLOCK' ? null : requestConditions(request);
	let chain: LockState[] = [];
	for (const current of getAncestorPaths(resourcePath)) {
		let state = await readLockState(bucket, current, sidecarConfig, current !== resourcePath);
		chain.push(state);
		let locks = scopedLocks(resourcePath, state);
		if (!locks.length) continue;
		// 按需读到实际锁根即可；未读到的祖先条件由守卫内的权限检查复核。
		let tokens = groups?.size ? submittedTokens(groups, chain) : [];
		if (tokens instanceof Response) continue;
		let lockDetails = locks.find((lock) => direct.includes(lock.token) || tokens.includes(lock.token));
		if (lockDetails) return { ...state, lockDetails };
	}
	return null;
}
