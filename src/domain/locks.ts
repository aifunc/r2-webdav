import {
	DEFAULT_LOCK_TIMEOUT,
	LOCK_METADATA_KEYS,
	LOCK_RECORDS_METADATA_KEY,
	MAX_LOCK_TIMEOUT,
	MUTATION_GUARD_LEASE_MS,
	VALID_LOCK_DEPTHS,
} from '../shared/constants';
import { escapeXml } from '../shared/escape';
import { DEFAULT_SIDECAR_CONFIG, getSidecarPrefix } from '../shared/sidecar';
import { getSidecarKey, isSidecarKey, parseInlineResourceSidecar, readResourceSidecarState } from './directories';
import { decodeResourcePath, getAncestorPaths, getCollectionPrefix, getResourceHref, isCollectionObject } from './path';
import { listAll } from './storage';
import type { ResourceSidecarState } from './directories';
import type { LockDetails, SidecarConfig } from '../shared/types';

const SUPPORTED_LOCK_SCOPES: LockDetails['scope'][] = ['exclusive', 'shared'];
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
					timeout: 'Infinite',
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

export function getSupportedLock(): string {
	return SUPPORTED_LOCK_SCOPES.map(
		(scope) => `<lockentry><lockscope><${scope} /></lockscope><locktype><write /></locktype></lockentry>`,
	).join('');
}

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

function getScopedLockDetails(
	resourcePath: string,
	candidate: string,
	customMetadata: Record<string, string> | undefined,
	options: { ignoreSharedLocksOnTarget?: boolean } = {},
): LockDetails[] {
	return filterScopedLockDetails(resourcePath, candidate, getLockDetails(customMetadata), options);
}

function filterScopedLockDetails(
	resourcePath: string,
	candidate: string,
	lockDetails: LockDetails[],
	options: { ignoreSharedLocksOnTarget?: boolean } = {},
): LockDetails[] {
	return lockDetails.filter(
		(lockDetail) =>
			(candidate === resourcePath || lockDetail.depth === 'infinity') &&
			!(options.ignoreSharedLocksOnTarget && candidate === resourcePath && lockDetail.scope === 'shared'),
	);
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

function renderActiveLock(lockDetail: LockDetails): string {
	return `<activelock><locktype><write /></locktype><lockscope><${lockDetail.scope} /></lockscope><depth>${lockDetail.depth}</depth>${lockDetail.owner ? `<owner>${escapeXml(lockDetail.owner)}</owner>` : ''}<timeout>${escapeXml(lockDetail.timeout)}</timeout><locktoken><href>urn:uuid:${escapeXml(lockDetail.token)}</href></locktoken><lockroot><href>${escapeXml(lockDetail.root)}</href></lockroot></activelock>`;
}

export function getLockDiscovery(lockDetails: LockDetails | LockDetails[]): string {
	let lockDetailList = Array.isArray(lockDetails) ? lockDetails : [lockDetails];
	return lockDetailList.map(renderActiveLock).join('');
}

function hasMatchingLockToken(lockDetails: LockDetails[], requestLockTokens: string[]): boolean {
	return lockDetails.some((lockDetail) => requestLockTokens.includes(lockDetail.token));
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

export async function readLockState(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<{
	resourcePath: string;
	resource: R2Object | null;
	locks: LockDetails[];
	sidecarKey: string | null;
	sidecarLocks: LockDetails[];
	objectLocks: LockDetails[];
	sidecarExists: boolean;
}> {
	let sidecarKey = getSidecarKey(resourcePath, sidecarConfig);
	let [resource, sidecarState] = await Promise.all([
		bucket.head(resourcePath),
		readResourceSidecarState(bucket, sidecarKey),
	]);
	let effectiveSidecar = readMatchingSidecarLocks(resource, sidecarState);
	let sidecarExists = effectiveSidecar.exists;
	let sidecarLocks = effectiveSidecar.locks;
	let objectLocks = getLockDetails(resource?.customMetadata);
	if (sidecarExists) {
		objectLocks = [];
	} else {
		sidecarLocks = [];
	}
	let locks = sidecarExists ? sidecarLocks : objectLocks;
	return {
		resourcePath,
		resource,
		locks,
		sidecarKey: sidecarExists ? sidecarKey : null,
		sidecarLocks,
		objectLocks,
		sidecarExists,
	};
}

export function upsertLockDetails(
	currentLocks: LockDetails[],
	lockDetails: LockDetails,
	existingLock: LockDetails | undefined,
): LockDetails[] {
	if (existingLock === undefined) {
		return [...currentLocks, lockDetails];
	}
	return currentLocks.map((currentLock) => (currentLock.token === existingLock.token ? lockDetails : currentLock));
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
	let lockTokens: string[] = [];
	let directLockToken = request.headers.get('Lock-Token');
	if (directLockToken) {
		lockTokens.push(normalizeLockToken(directLockToken));
	}

	return [...new Set(lockTokens)];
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

			while (index < value.length) {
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

async function evaluateIfHeaderConditions(request: Request, bucket: R2Bucket): Promise<boolean | null> {
	let ifHeader = request.headers.get('If');
	if (ifHeader === null || ifHeader.trim() === '') {
		return null;
	}

	let conditionLists = parseIfHeader(ifHeader, request.url);
	if (conditionLists === null || conditionLists.length === 0) {
		return false;
	}

	let requestPath: string;
	try {
		requestPath = decodeResourcePath(new URL(request.url).pathname);
	} catch {
		return false;
	}
	let requestResource = await bucket.head(requestPath);
	// RFC 4918 §10.4.2：只要有一个条件列表为真即可；没有标签的列表作用于 Request-URI，
	// 带标签的列表作用于标签资源。token 条件此处先视为可满足，随后逐资源校验 token。
	for (const { conditions, tagPath } of conditionLists) {
		let conditionPath = tagPath === null ? requestPath : tagPath;
		let resource = conditionPath === requestPath ? requestResource : await bucket.head(conditionPath);
		if (matchConditionsBeforeLockCheck(conditions, resource)) {
			return true;
		}
	}
	return false;
}

function collectPositiveLockTokens(conditions: IfHeaderStateCondition[]): string[] {
	return conditions.flatMap((condition) => {
		if (condition.kind !== 'token' || condition.negated) {
			return [];
		}

		let token = normalizeLockToken(condition.value);
		return token === '' || token.toLowerCase() === 'dav:no-lock' ? [] : [token];
	});
}

function formatIfCondition(condition: IfHeaderStateCondition): string {
	let prefix = condition.negated ? 'Not ' : '';
	return `${prefix}${condition.kind === 'etag' ? `[${condition.value}]` : `<${condition.value}>`}`;
}

function isInternalDeleteTargetTag(tagPath: string | null, targetPath: string): boolean {
	return tagPath !== null && (targetPath === '' || tagPath === targetPath || tagPath.startsWith(`${targetPath}/`));
}

/**
 * 内部 DELETE 只继承目标相关的 If 条件与锁 token。
 * 无标签的 ETag 条件属于源请求（COPY/MOVE 的源资源），内部 DELETE 的
 * Request-URI 是目标路径；若原样转发，A06 的 If 求值会拿目标 ETag 去匹配
 * 源 ETag，误报 412。无标签列表因此只保留正向锁 token。
 * 标签指向目标或目标后代的列表则原样保留，使目标 ETag 与后代锁 token 继续生效。
 */
export function buildInternalDeleteIfHeader(
	ifHeader: string | null,
	requestUrl: string,
	targetPath: string,
): string | null {
	let conditionLists = parseIfHeader(ifHeader, requestUrl);
	if (conditionLists === null) {
		return null;
	}

	let taggedConditions: string[] = [];
	let tokens = new Map<string, string>();
	for (const { conditions, tagPath } of conditionLists) {
		if (tagPath !== null && isInternalDeleteTargetTag(tagPath, targetPath)) {
			taggedConditions.push(`<${getResourceHref(tagPath, false)}>(${conditions.map(formatIfCondition).join(' ')})`);
			continue;
		}
		for (const condition of conditions) {
			if (condition.kind !== 'token' || condition.negated) {
				continue;
			}
			let token = normalizeLockToken(condition.value);
			if (token === '' || token.toLowerCase() === 'dav:no-lock' || tokens.has(token)) {
				continue;
			}
			tokens.set(token, condition.value);
		}
	}

	let tokenConditions = [...tokens.values()].map((token) => `(<${token}>)`);
	let result = [...taggedConditions, ...tokenConditions].join(' ');
	return result === '' ? null : result;
}

export function getRequestLockTokensForTarget(
	request: Request,
	requestResource: R2Object | null,
	targetPath: string,
	targetResource: R2Object | null,
	options: { includeDirectTokens?: boolean } = {},
): { unsupported: boolean; tokens: string[] } {
	let conditionLists = parseIfHeader(request.headers.get('If'), request.url);
	if (conditionLists === null) {
		return { unsupported: true, tokens: [] };
	}

	let tokens = options.includeDirectTokens === false ? [] : getDirectRequestLockTokens(request);
	for (const { conditions, tagPath } of conditionLists) {
		if (
			conditions.some(
				(condition) =>
					condition.kind === 'token' && condition.negated && condition.value.toLowerCase() !== 'dav:no-lock',
			)
		) {
			return { unsupported: true, tokens: [] };
		}
		if (tagPath !== null && tagPath !== targetPath) {
			continue;
		}

		let resource = tagPath === null ? requestResource : targetResource;
		if (!matchConditionsBeforeLockCheck(conditions, resource)) {
			continue;
		}

		tokens.push(...collectPositiveLockTokens(conditions));
	}

	return { unsupported: false, tokens: [...new Set(tokens)] };
}

function getResourcePathFromSidecarKey(key: string, sidecarConfig: SidecarConfig): string {
	return key.slice(`${getSidecarPrefix(sidecarConfig)}/`.length, -'.json'.length);
}

export function extractLockOwner(body: string): string | undefined {
	let owner = body.match(/<owner(?:\s[^>]*)?>([\s\S]*?)<\/owner>/i)?.[1];
	if (owner === undefined) {
		return undefined;
	}

	owner = owner.trim();
	return owner === '' ? undefined : owner;
}

export async function assertLockPermission(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	options: { ignoreSharedLocksOnTarget?: boolean } = {},
): Promise<Response | null> {
	let requestResource = resourcePath === '' ? null : await bucket.head(resourcePath);
	let ifHeaderResult = await evaluateIfHeaderConditions(request, bucket);
	if (ifHeaderResult === false) {
		return createLockFailureResponse('preconditionFailed');
	}
	let ancestorStates = await Promise.all(
		getAncestorPaths(resourcePath).map(async (candidate) => {
			let [resource, sidecarState] = await Promise.all([
				candidate === '' ? null : bucket.head(candidate),
				readResourceSidecarState(bucket, getSidecarKey(candidate, sidecarConfig)),
			]);
			let effectiveSidecar = readMatchingSidecarLocks(resource, sidecarState);
			return { candidate, resource, ...effectiveSidecar };
		}),
	);
	let existingLockTokens = new Set<string>();
	for (const { candidate, resource, exists, locks } of ancestorStates) {
		let lockDetails = exists
			? filterScopedLockDetails(resourcePath, candidate, locks, options)
			: getScopedLockDetails(resourcePath, candidate, resource?.customMetadata, options);
		for (const lockDetail of lockDetails) {
			existingLockTokens.add(lockDetail.token);
		}
		if (lockDetails.length === 0) {
			continue;
		}

		let requestLockTokens = getRequestLockTokensForTarget(request, requestResource, candidate, resource);
		if (requestLockTokens.unsupported) {
			return createLockFailureResponse('preconditionFailed');
		}
		if (!hasMatchingLockToken(lockDetails, requestLockTokens.tokens)) {
			return createLockFailureResponse('locked');
		}
	}

	// RFC 4918 §10.4.1: If 头提交的正向锁 token 必须对应一条现存锁，否则该 If 条件为假 → 412。
	// Lock-Token 头是 UNLOCK 的操作参数而非 If 条件（§9.11），不参与此校验；
	// 无效 token 由 handleUnlock 经 findMatchingLock 返回 409。
	let requestLockTokens = getRequestLockTokensForTarget(request, requestResource, resourcePath, requestResource, {
		includeDirectTokens: false,
	});
	if (!requestLockTokens.unsupported) {
		for (const token of requestLockTokens.tokens) {
			if (!existingLockTokens.has(token)) {
				return createLockFailureResponse('preconditionFailed');
			}
		}
	}

	return null;
}

export async function assertNoDescendantLockConflicts(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	requestedScope: LockDetails['scope'] = 'exclusive',
): Promise<Response | null> {
	let prefix = getCollectionPrefix(resourcePath);
	for await (let descendant of listAll(bucket, prefix, true, ['customMetadata'])) {
		if (descendant.key === resourcePath) {
			continue;
		}
		let lockDetails = getLockDetails(descendant.customMetadata);
		if (lockDetails.length === 0) {
			continue;
		}
		let sidecarState = await readResourceSidecarState(bucket, getSidecarKey(descendant.key, sidecarConfig));
		if (readMatchingSidecarLocks(descendant, sidecarState).exists) {
			continue;
		}
		if (lockDetails.some((lock) => requestedScope === 'exclusive' || lock.scope === 'exclusive')) {
			return createLockFailureResponse('locked');
		}
	}

	let sidecarPrefix = `${getSidecarPrefix(sidecarConfig)}/${resourcePath === '' ? '' : `${resourcePath}/`}`;
	for await (let object of listAll(bucket, sidecarPrefix, true, ['customMetadata'])) {
		if (!isSidecarKey(object.key, sidecarConfig)) {
			continue;
		}
		if (getResourcePathFromSidecarKey(object.key, sidecarConfig) === resourcePath) {
			continue;
		}
		let sidecar = parseInlineResourceSidecar(object) ?? (await readResourceSidecarState(bucket, object.key)).sidecar;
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
): Promise<Response | null> {
	let lockResponse = await assertLockPermission(request, bucket, resourcePath, sidecarConfig);
	if (lockResponse !== null) {
		return lockResponse;
	}

	let requestResource = resourcePath === '' ? null : await bucket.head(resourcePath);
	let prefix = getCollectionPrefix(resourcePath);
	for await (let descendant of listAll(bucket, prefix, true, ['customMetadata'])) {
		let lockDetails = getLockDetails(descendant.customMetadata);
		if (lockDetails.length > 0) {
			let sidecarState = await readResourceSidecarState(bucket, getSidecarKey(descendant.key, sidecarConfig));
			if (readMatchingSidecarLocks(descendant, sidecarState).exists) {
				continue;
			}
			let requestLockTokens = getRequestLockTokensForTarget(request, requestResource, descendant.key, descendant);
			if (requestLockTokens.unsupported) {
				return createLockFailureResponse('preconditionFailed');
			}
			if (!hasMatchingLockToken(lockDetails, requestLockTokens.tokens)) {
				return createLockFailureResponse('locked');
			}
		}
	}

	let sidecarPrefix = `${getSidecarPrefix(sidecarConfig)}/${resourcePath === '' ? '' : `${resourcePath}/`}`;
	for await (let object of listAll(bucket, sidecarPrefix, true, ['customMetadata'])) {
		if (!isSidecarKey(object.key, sidecarConfig)) {
			continue;
		}
		let sidecar = parseInlineResourceSidecar(object) ?? (await readResourceSidecarState(bucket, object.key)).sidecar;
		let lockDetails = sidecar?.locks ?? [];
		if (lockDetails.length === 0) {
			continue;
		}

		let currentPath = getResourcePathFromSidecarKey(object.key, sidecarConfig);
		let requestLockTokens = getRequestLockTokensForTarget(
			request,
			requestResource,
			currentPath,
			await bucket.head(currentPath),
		);
		if (requestLockTokens.unsupported) {
			return createLockFailureResponse('preconditionFailed');
		}
		if (!hasMatchingLockToken(lockDetails, requestLockTokens.tokens)) {
			return createLockFailureResponse('locked');
		}
	}

	return null;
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
): Promise<{ resource: R2Object | null; lockDetails: LockDetails; sidecarKey: string | null } | null> {
	let requestResource = resourcePath === '' ? null : await bucket.head(resourcePath);
	for (const current of getAncestorPaths(resourcePath)) {
		let [resource, sidecarState] = await Promise.all([
			bucket.head(current),
			readResourceSidecarState(bucket, getSidecarKey(current, sidecarConfig)),
		]);
		let effectiveSidecar = readMatchingSidecarLocks(resource, sidecarState);
		let requestLockTokens = getRequestLockTokensForTarget(request, requestResource, current, resource);
		if (requestLockTokens.unsupported) {
			return null;
		}
		if (!effectiveSidecar.exists) {
			let lockDetails = getScopedLockDetails(resourcePath, current, resource?.customMetadata).find((lockDetail) =>
				requestLockTokens.tokens.includes(lockDetail.token),
			);
			if (lockDetails !== undefined) {
				return { resource, lockDetails, sidecarKey: null };
			}
			continue;
		}

		let sidecarLockDetails = filterScopedLockDetails(resourcePath, current, effectiveSidecar.locks).find((lockDetail) =>
			requestLockTokens.tokens.includes(lockDetail.token),
		);
		if (sidecarLockDetails !== undefined) {
			return {
				resource,
				lockDetails: sidecarLockDetails,
				sidecarKey: getSidecarKey(current, sidecarConfig),
			};
		}
	}
	return null;
}
