import {
	acquireResourceMutationGuard,
	createGuardAwareBucket,
	LockMutationGuardLostError,
	assertLockPermission,
	assertNoDescendantLockConflicts,
	determineLockDepth,
	findMatchingLock,
	getLockDetails,
	hasLockScopeConflict,
	normalizeLockToken,
	parseTimeout,
	getPreservedCustomMetadata,
	upsertLockDetails,
	withLockMetadata,
	readLockState,
} from '../../domain/locks';
import {
	getParentPath,
	getResourceHref,
	hasTrailingSlashPath,
	isCollectionObject,
	makeResourcePath,
} from '../../domain/path';
import { hasCollectionResourceOrImplicit, rewriteStoredObject } from '../../domain/storage';
import { createRequestReadCacheBucket } from '../../domain/request-cache';
import { DEFAULT_SIDECAR_CONFIG } from '../../shared/sidecar';
import type { DirectorySidecar, LockDetails, SidecarConfig } from '../../shared/types';
import {
	getDirectorySidecarKey,
	legacyMarkerToSidecar,
	readLegacyDirectoryMarker,
	readLegacyFileSidecar,
	stripLocksAndDeadProperties,
	updateDirectorySidecar,
	updateFileSidecar,
} from '../../domain/directories';
import { createTextResponse, normalizeDepthHeader, readXmlBodyWithLimit, xmlResponse } from '../responses';
import { getLockDiscovery, parseLockRequest } from '../xml';

async function withLockGuard(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig,
	mutationGuard: DurableObjectNamespace | undefined,
	handler: (request: Request, bucket: R2Bucket, sidecarConfig: SidecarConfig, guardPath: string) => Promise<Response>,
): Promise<Response> {
	let resourcePath = makeResourcePath(request);
	// 子路径可以引用祖先的 infinity 锁。预读只决定守卫范围；取得守卫后重新验证令牌和实际存储路径。
	let hint =
		resourcePath && (request.headers.has('If') || request.headers.has('Lock-Token'))
			? await findMatchingLock(request, bucket, resourcePath, sidecarConfig)
			: null;
	let guardPath = hint?.resourcePath ?? resourcePath;
	let guard = await acquireResourceMutationGuard(bucket, guardPath, sidecarConfig, mutationGuard);
	if (guard === 'unavailable') {
		return createTextResponse('unavailable');
	}
	if (guard === null) {
		return createTextResponse('locked');
	}
	if (guard.isLost()) {
		await guard.release();
		return createTextResponse('unavailable');
	}
	let guardedBucket = createRequestReadCacheBucket(createGuardAwareBucket(bucket, guard));
	try {
		if (resourcePath && hasTrailingSlashPath(request)) {
			let object = await guardedBucket.head(resourcePath);
			if (object && !isCollectionObject(object)) return createTextResponse('notFound');
		}
		return await handler(request, guardedBucket, sidecarConfig, guardPath);
	} catch (error) {
		if (error instanceof LockMutationGuardLostError) {
			return createTextResponse('unavailable');
		}
		throw error;
	} finally {
		await guard.release();
	}
}

export function handleLock(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	mutationGuard?: DurableObjectNamespace,
): Promise<Response> {
	return withLockGuard(request, bucket, sidecarConfig, mutationGuard, acquireLock);
}

async function acquireLock(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig,
	guardPath: string,
): Promise<Response> {
	let resourcePath = makeResourcePath(request);
	let rawDepthHeader = request.headers.get('Depth');
	let depthHeader = rawDepthHeader === null ? null : normalizeDepthHeader(rawDepthHeader);
	if (depthHeader !== null && depthHeader !== '0' && depthHeader !== 'infinity') {
		return createTextResponse('badRequest');
	}
	if (rawDepthHeader !== null && depthHeader === null) {
		return createTextResponse('badRequest');
	}

	let body = await readXmlBodyWithLimit(request);
	if (body === null) {
		return createTextResponse('payloadTooLarge');
	}
	let isRefreshRequest = body === '';
	let parsedLockRequest = isRefreshRequest ? null : parseLockRequest(body);
	if (!isRefreshRequest && parsedLockRequest === null) {
		return createTextResponse('badRequest');
	}
	let requestedScope: LockDetails['scope'] = parsedLockRequest?.scope ?? 'exclusive';
	let owner = parsedLockRequest?.owner;
	let refreshTarget = isRefreshRequest ? await findMatchingLock(request, bucket, resourcePath, sidecarConfig) : null;
	let lockState = refreshTarget ?? (await readLockState(bucket, resourcePath, sidecarConfig));
	let resource = lockState.resource;
	let sidecarExists = lockState.sidecarExists;
	let isDirectoryTarget = resource
		? isCollectionObject(resource)
		: sidecarExists ||
			(!isRefreshRequest && (await hasCollectionResourceOrImplicit(bucket, resourcePath, sidecarConfig)));
	let createsFile = !isRefreshRequest && !resource && !isDirectoryTarget && !hasTrailingSlashPath(request);
	let lockResponse = await assertLockPermission(request, bucket, resourcePath, sidecarConfig, {
		acquire: isRefreshRequest ? undefined : requestedScope,
		membership: createsFile ? 'always' : undefined,
	});
	if (lockResponse !== null) {
		return lockResponse;
	}

	if (isRefreshRequest && !refreshTarget) return createTextResponse('badRequest');
	if (refreshTarget && refreshTarget.resourcePath !== guardPath) return createTextResponse('preconditionFailed');
	if (refreshTarget) resourcePath = refreshTarget.resourcePath;
	let existingLock = refreshTarget?.lockDetails;
	let sidecarKey = lockState.sidecarKey;
	if (resource === null && !isRefreshRequest) {
		let parentPath = getParentPath(resourcePath);
		if (!(await hasCollectionResourceOrImplicit(bucket, parentPath, sidecarConfig))) {
			return createTextResponse('conflict');
		}
		if (createsFile) {
			resource = await bucket.put(resourcePath, new Uint8Array(), { onlyIf: { etagDoesNotMatch: '*' } });
			if (!resource) return createTextResponse('conflict');
		}
	}

	if (resource === null && !isDirectoryTarget) {
		return createTextResponse('notFound');
	}
	if (existingLock === undefined && hasLockScopeConflict(lockState.locks, requestedScope)) {
		return createTextResponse('locked');
	}

	let baseSidecar: DirectorySidecar | null = null;
	if (isDirectoryTarget && !sidecarExists) {
		let legacy = resource ? readLegacyDirectoryMarker(resource.customMetadata) : undefined;
		baseSidecar = legacy ? legacyMarkerToSidecar(legacy) : { kind: 'directory' };
		sidecarKey = getDirectorySidecarKey(resourcePath, sidecarConfig);
	}

	let resourceType = resource?.customMetadata?.resourcetype ?? (isDirectoryTarget ? '<collection />' : undefined);
	let depth = existingLock?.depth ?? determineLockDepth(resourceType, depthHeader);

	if (existingLock === undefined && depth === 'infinity') {
		// RFC 4918 §9.10.3：深度无限的新锁覆盖全部成员；任一后代已有锁时必须整体失败，
		// 不能只检查目标资源自身的 currentLocks。
		let descendantLockResponse = await assertNoDescendantLockConflicts(
			bucket,
			resourcePath,
			sidecarConfig,
			requestedScope,
		);
		if (descendantLockResponse !== null) {
			return descendantLockResponse;
		}
	}

	// 续期时 resourcePath 已指向确认过的锁根，历史记录可能缺失或误填 root。
	let root = getResourceHref(resourcePath, isDirectoryTarget);
	let lockDetails: LockDetails = {
		token: existingLock?.token ?? crypto.randomUUID(),
		owner: owner ?? existingLock?.owner,
		scope: existingLock?.scope ?? requestedScope,
		depth,
		...parseTimeout(request.headers.get('Timeout')),
		root,
	};
	let writtenLocks: LockDetails[] = [];
	if (isDirectoryTarget) {
		if (sidecarKey === null) {
			return createTextResponse('notFound');
		}
		let writeResponse = await updateDirectorySidecar(bucket, sidecarKey, (currentSidecar, currentExists) => {
			// 优先使用重读状态做冲突检测；仅当 sidecar 确实不存在时才回退到 baseSidecar
			// （隐式/legacy 集合的首次 sidecar 化）。否则并发首次 LOCK 会因 baseSidecar
			// 短路而绕过 etag 重试的重读，后写覆盖先写、破坏排他锁完整性。
			let base = currentExists ? (currentSidecar ?? { kind: 'directory' as const }) : (baseSidecar ?? undefined);
			if (base === undefined) {
				return createTextResponse(existingLock ? 'preconditionFailed' : 'notFound');
			}
			let locks = base.locks ?? [];
			if (existingLock === undefined && hasLockScopeConflict(locks, requestedScope)) {
				return createTextResponse('locked');
			}
			let nextLocks = upsertLockDetails(locks, lockDetails, existingLock);
			if (!nextLocks) return createTextResponse('preconditionFailed');
			writtenLocks = nextLocks;
			return {
				...base,
				locks: nextLocks.length > 0 ? nextLocks : undefined,
			};
		});
		if (writeResponse !== null) {
			return writeResponse;
		}

		if (resource !== null && isCollectionObject(resource)) {
			// sidecar 已写入且为目录元数据真源；legacy marker 清理若因并发改写失败，
			// 仅残留冗余 marker（sidecar 优先），不应让客户端看到误导性的 404。
			await rewriteStoredObject(
				bucket,
				resource.key,
				stripLocksAndDeadProperties(resource.customMetadata),
				resource.httpMetadata,
			);
		}
	} else {
		if (resource === null) {
			return createTextResponse('notFound');
		}
		let targetSidecarKey = sidecarKey ?? getDirectorySidecarKey(resourcePath, sidecarConfig);
		let baseFileSidecar = sidecarExists ? undefined : readLegacyFileSidecar(resource.customMetadata);
		let writeResponse = await updateFileSidecar(bucket, targetSidecarKey, (currentSidecar, currentExists) => {
			let base =
				currentExists && currentSidecar !== undefined ? currentSidecar : (baseFileSidecar ?? { kind: 'file' as const });
			let locks = base.locks ?? [];
			if (existingLock === undefined && hasLockScopeConflict(locks, requestedScope)) {
				return createTextResponse('locked');
			}
			let nextLocks = upsertLockDetails(locks, lockDetails, existingLock);
			if (!nextLocks) return createTextResponse('preconditionFailed');
			writtenLocks = nextLocks;
			return {
				...base,
				kind: 'file' as const,
				locks: nextLocks.length > 0 ? nextLocks : undefined,
			};
		});
		if (writeResponse !== null) {
			return writeResponse;
		}
	}

	return xmlResponse(
		`<?xml version="1.0" encoding="utf-8"?>\n<prop xmlns="DAV:"><lockdiscovery>${getLockDiscovery(writtenLocks, root)}</lockdiscovery></prop>`,
		existingLock ? 200 : 201,
		{
			'Lock-Token': `<urn:uuid:${lockDetails.token}>`,
			...(existingLock ? {} : { Location: root }),
		},
	);
}

export function handleUnlock(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	mutationGuard?: DurableObjectNamespace,
): Promise<Response> {
	return withLockGuard(request, bucket, sidecarConfig, mutationGuard, unlockResource);
}

async function unlockResource(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig,
	guardPath: string,
): Promise<Response> {
	let resourcePath = makeResourcePath(request);
	let lockState = await readLockState(bucket, resourcePath, sidecarConfig);
	let resource = lockState.resource;
	let sidecarExists = lockState.sidecarExists;
	let isFileResource = resource !== null && !isCollectionObject(resource);
	let isDirectoryTarget =
		!isFileResource &&
		(sidecarExists ||
			isCollectionObject(resource) ||
			(resource === null && (await hasCollectionResourceOrImplicit(bucket, resourcePath, sidecarConfig))));
	if (resource === null && !isDirectoryTarget) {
		return createTextResponse('notFound');
	}

	let lockToken = request.headers.get('Lock-Token');
	if (lockToken === null) {
		return createTextResponse('badRequest');
	}

	let lockResponse = await assertLockPermission(request, bucket, resourcePath, sidecarConfig);
	if (lockResponse !== null) {
		return lockResponse;
	}

	let normalizedToken = normalizeLockToken(lockToken);
	// 锁由 token 标识（RFC 4918 §9.11），可能在祖先（infinity）而非 request path；按 token 定位实际存储位置移除。
	let matching = await findMatchingLock(request, bucket, resourcePath, sidecarConfig);
	if (!matching || matching.resourcePath !== guardPath || matching.lockDetails.token !== normalizedToken) {
		return createTextResponse('conflict');
	}

	if (matching.sidecarKey !== null) {
		let matchingIsFile = matching.resource !== null && !isCollectionObject(matching.resource);
		let writeResponse = matchingIsFile
			? await updateFileSidecar(bucket, matching.sidecarKey, (currentSidecar, currentExists) => {
					let base = currentExists && currentSidecar !== undefined ? currentSidecar : undefined;
					if (base === undefined) {
						return createTextResponse('notFound');
					}
					let locks = base.locks ?? [];
					if (!locks.some((lock) => lock.token === normalizedToken)) {
						return createTextResponse('conflict');
					}
					let remaining = locks.filter((lock) => lock.token !== normalizedToken);
					return { ...base, kind: 'file' as const, locks: remaining.length > 0 ? remaining : undefined };
				})
			: await updateDirectorySidecar(bucket, matching.sidecarKey, (currentSidecar, currentExists) => {
					let base = currentExists ? (currentSidecar ?? { kind: 'directory' as const }) : undefined;
					if (base === undefined) {
						return createTextResponse('notFound');
					}
					let locks = base.locks ?? [];
					if (!locks.some((lock) => lock.token === normalizedToken)) {
						return createTextResponse('conflict');
					}
					let remaining = locks.filter((lock) => lock.token !== normalizedToken);
					return { ...base, locks: remaining.length > 0 ? remaining : undefined };
				});
		if (writeResponse !== null) {
			return writeResponse;
		}

		if (matching.resource !== null && isCollectionObject(matching.resource)) {
			// 与 handleLock 同理：sidecar 锁已移除且 sidecar 为真源，
			// legacy marker 清理失败仅残留冗余 marker，不应误报 404。
			await rewriteStoredObject(
				bucket,
				matching.resource.key,
				stripLocksAndDeadProperties(matching.resource.customMetadata),
				matching.resource.httpMetadata,
			);
		}
	} else {
		if (matching.resource === null) {
			return createTextResponse('notFound');
		}
		if (!isCollectionObject(matching.resource)) {
			let legacySidecar = readLegacyFileSidecar(matching.resource.customMetadata);
			let sidecarKey = getDirectorySidecarKey(matching.resource.key, sidecarConfig);
			let writeResponse = await updateFileSidecar(bucket, sidecarKey, (currentSidecar, currentExists) => {
				if (currentExists && currentSidecar !== undefined) {
					return createTextResponse('conflict');
				}
				let locks = legacySidecar.locks ?? [];
				if (!locks.some((lock) => lock.token === normalizedToken)) {
					return createTextResponse('conflict');
				}
				let remaining = locks.filter((lock) => lock.token !== normalizedToken);
				return {
					...legacySidecar,
					kind: 'file' as const,
					locks: remaining.length > 0 ? remaining : undefined,
				};
			});
			if (writeResponse !== null) {
				return writeResponse;
			}
		} else {
			let preservedMetadata = getPreservedCustomMetadata(matching.resource.customMetadata);
			let updatedLocks = getLockDetails(preservedMetadata).filter((lock) => lock.token !== normalizedToken);
			let updated = await rewriteStoredObject(
				bucket,
				matching.resource.key,
				withLockMetadata(preservedMetadata, updatedLocks),
				matching.resource.httpMetadata,
			);
			if (!updated) {
				return createTextResponse('notFound');
			}
		}
	}

	return new Response(null, { status: 204 });
}
