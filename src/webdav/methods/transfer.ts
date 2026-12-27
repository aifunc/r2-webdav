import {
	assertLockPermission,
	assertRecursiveDeletePermission,
	getPreservedCustomMetadata,
	rewriteLockRoots,
	stripLockMetadata,
} from '../../domain/locks';
import {
	getDirectorySidecarKey,
	parseDirectorySidecar,
	putResourceSidecar,
	readLegacyFileSidecar,
	readResourceSidecarState,
	serializeDirectorySidecar,
	SIDECAR_INLINE_METADATA_KEY,
	stripLocksAndDeadProperties,
	stripSidecarLocks,
} from '../../domain/directories';
import { isCollectionObject, getResourceHref, hasTrailingSlashPath, makeResourcePath } from '../../domain/path';
import {
	deleteInBatches,
	type DeleteScan,
	DirectoryTransferConflictError,
	type MoveSourceListing,
	pendingMoveKey,
	protectFileRemoval,
	resolveResource,
	transferDirectoryResources,
	transferObject,
} from '../../domain/storage';
import { DEFAULT_SIDECAR_CONFIG, getSidecarPrefix } from '../../shared/sidecar';
import type { FileSidecar, SidecarConfig } from '../../shared/types';
import {
	assertUnmodifiedSince,
	buildResourceVersionHeaders,
	checkPreconditions,
	ensureParentCollectionResource,
} from '../http/shared';
import {
	type DestinationTarget,
	createTextResponse,
	normalizeDepthHeader,
	parseOverwriteHeader,
	resolveDestinationTarget,
	transferCompletedResponse,
} from '../responses';

// 文件写入显式集合 URI 时，只能替换可证明由 MKCOL 写出的纯净空目录。
async function inspectCollectionTargetForFile(
	bucket: R2Bucket,
	destination: string,
	config: SidecarConfig,
	overwrite: boolean,
): Promise<{ key: string; uploaded: Date } | Response | null> {
	let key = getDirectorySidecarKey(destination, config);
	let object = await bucket.get(key);
	let uploaded: Date | undefined;
	if (object) {
		let inline = object.customMetadata?.[SIDECAR_INLINE_METADATA_KEY];
		if (!overwrite || !inline || object.size !== inline.length) {
			await object.body.cancel?.();
			return createTextResponse(overwrite ? 'conflict' : 'preconditionFailed');
		}
		// 普通读取会优先使用内联并过滤未知字段，不能作为删除正文的依据。
		let body = await object.text();
		uploaded = parseDirectorySidecar(body)?.uploaded;
		if (
			!uploaded ||
			body !== inline ||
			body !== serializeDirectorySidecar({ kind: 'directory', uploaded }) ||
			Object.keys(object.customMetadata ?? {}).length !== 1 ||
			Object.keys(object.httpMetadata ?? {}).length !== 0
		) {
			return createTextResponse('conflict');
		}
	}
	// 不过滤内部键或恢复标记，任何子项或不完整的结果都不足以证明目录为空。
	for (let prefix of [`${destination}/`, `${getSidecarPrefix(config)}/${destination}/`]) {
		let page = await bucket.list({ prefix, limit: 1 });
		if (page.objects.length || page.truncated || page.delimitedPrefixes?.length) {
			return createTextResponse(overwrite ? 'conflict' : 'preconditionFailed');
		}
	}
	return uploaded ? { key, uploaded } : null;
}

function buildTransferredFileSidecar(source: FileSidecar, destination: string, moveLocks: boolean): FileSidecar {
	let transferred: FileSidecar = { kind: 'file' };
	if (source.props !== undefined) {
		transferred.props = source.props;
	}
	if (moveLocks && source.locks !== undefined && source.locks.length > 0) {
		transferred.locks = source.locks.map((lockDetail) => ({
			...lockDetail,
			root: getResourceHref(destination, false),
		}));
	}
	return transferred;
}

function hasFileSidecarMetadata(sidecar: FileSidecar): boolean {
	return (
		(sidecar.props !== undefined && Object.keys(sidecar.props).length > 0) ||
		(sidecar.locks !== undefined && sidecar.locks.length > 0)
	);
}

async function transferFile(
	bucket: R2Bucket,
	object: R2Object,
	destination: string,
	sidecarConfig: SidecarConfig,
	moveScan: DeleteScan | undefined,
	replacedCollection?: Set<string>,
): Promise<Response | Headers> {
	let move = moveScan !== undefined;
	let sourceKey = getDirectorySidecarKey(object.key, sidecarConfig);
	let targetKey = getDirectorySidecarKey(destination, sidecarConfig);
	let source = await readResourceSidecarState(bucket, sourceKey);
	let target = await readResourceSidecarState(bucket, targetKey);
	let metadata = buildTransferredFileSidecar(
		source.sidecar?.kind === 'file' ? source.sidecar : readLegacyFileSidecar(object.customMetadata),
		destination,
		move,
	);
	let writeMetadata = hasFileSidecarMetadata(metadata);
	// 文件与同名目录共用一个 sidecar 键。不能在传输文件时覆盖目录或无法识别的元数据。
	if (!replacedCollection && writeMetadata && target.exists && target.sidecar?.kind !== 'file')
		return createTextResponse('conflict');
	let remove = move ? [object.key] : [];
	if (move && source.sidecar?.kind === 'file') remove.push(sourceKey);
	// PUT 会把旧目录标记改成文件。之后无法再区分未清理的旧子项和独立同名目录，必须先记录意图。
	replacedCollection?.delete(destination);
	if (move && replacedCollection?.size) {
		let key = pendingMoveKey(object.key, sidecarConfig);
		let pending = await bucket.put(key, JSON.stringify({ destination, replacedKeys: replacedCollection.size }), {
			onlyIf: { etagDoesNotMatch: '*' },
		});
		if (!pending) return createTextResponse('conflict');
		// 目标及旧项清理全部成功后，才和源文件一并删除。
		remove.push(key);
	}
	let stored = await transferObject(bucket, object, destination, stripLocksAndDeadProperties(object.customMetadata));
	if (!stored) return createTextResponse('notFound');
	if (writeMetadata) {
		await putResourceSidecar(bucket, targetKey, metadata);
		replacedCollection?.delete(targetKey);
	} else if (!replacedCollection && target.sidecar?.kind === 'file') {
		remove.push(targetKey);
	}
	if (replacedCollection?.size) await deleteInBatches(bucket, [...replacedCollection]);
	if (moveScan) await protectFileRemoval(bucket, object.key, sidecarConfig, moveScan, source);
	if (remove.length) await bucket.delete(remove);
	return buildResourceVersionHeaders(stored);
}

// 保留原请求的 URI；覆盖清理不能把源 If 条件重新解释为目标条件。
async function collectOverwriteKeys(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig,
	target: DestinationTarget,
	object: R2Object | null,
): Promise<Set<string> | Response> {
	let overwriteKeys = new Set<string>();
	let check = await assertRecursiveDeletePermission(request, bucket, target.path, sidecarConfig, { overwriteKeys });
	if (check instanceof Response) return check;
	let key = getDirectorySidecarKey(target.path, sidecarConfig);
	let state = await readResourceSidecarState(bucket, key);
	// 目标为文件时，同名目录并不属于被覆盖的文件。
	if (object && !isCollectionObject(object) && (overwriteKeys.size || state.sidecar?.kind === 'directory')) {
		return createTextResponse('conflict');
	}
	if (object) overwriteKeys.add(target.path);
	if (state.exists) overwriteKeys.add(key);
	return overwriteKeys;
}

export function handleCopy(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<Response> {
	return handleTransfer(request, bucket, sidecarConfig, false);
}

export function handleMove(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<Response> {
	return handleTransfer(request, bucket, sidecarConfig, true);
}

async function handleTransfer(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig,
	move: boolean,
): Promise<Response> {
	let resourcePath = makeResourcePath(request);
	let overwrite = parseOverwriteHeader(request.headers.get('Overwrite'));
	if (overwrite === null) {
		return createTextResponse('badRequest');
	}
	let destinationTarget = resolveDestinationTarget(request, resourcePath, sidecarConfig);
	if (destinationTarget instanceof Response) {
		return destinationTarget;
	}
	let destination = destinationTarget.path;

	// MOVE 会删除源，复用递归锁检查的源清单；COPY 不需要源写权限。
	let moveSource: MoveSourceListing | undefined = move ? { objects: [], sidecars: [] } : undefined;
	let scan =
		moveSource && (await assertRecursiveDeletePermission(request, bucket, resourcePath, sidecarConfig, { moveSource }));
	if (scan instanceof Response) return scan;
	let denied = await assertLockPermission(request, bucket, destination, sidecarConfig, {
		membership: 'always',
		incomingLockScope: moveSource?.lockScope,
	});
	if (denied) return denied;

	let resource = await resolveResource(bucket, resourcePath, sidecarConfig, scan);
	if (!resource || (!resource.isCollection && hasTrailingSlashPath(request))) return createTextResponse('notFound');
	let shallow = false;
	if (resource.isCollection) {
		let depth = normalizeDepthHeader(request.headers.get('Depth') ?? 'infinity');
		if (depth !== '0' && depth !== 'infinity') return createTextResponse('badRequest');
		// MOVE 即使收到 Depth: 0 也移动整个集合。
		shallow = !move && depth === '0';
	}

	let parentResponse = await ensureParentCollectionResource(bucket, destination, sidecarConfig);
	if (parentResponse !== null) {
		return parentResponse;
	}

	// 文件目标仅在 URI 明确带斜杠时查找同名虚拟目录；无斜杠仍按文件处理。
	let collectionUri = new URL(destinationTarget.header, request.url).pathname.endsWith('/');
	let destinationObject = await bucket.head(destination);
	let destinationCollection =
		resource.isCollection && !destinationObject ? await resolveResource(bucket, destination, sidecarConfig) : null;
	let emptyCollection =
		collectionUri && !resource.isCollection && !destinationObject
			? await inspectCollectionTargetForFile(bucket, destination, sidecarConfig, overwrite)
			: null;
	if (emptyCollection instanceof Response) return emptyCollection;
	let destinationExists = destinationObject !== null || destinationCollection !== null || emptyCollection !== null;
	if (!overwrite && destinationExists) {
		return createTextResponse('preconditionFailed');
	}
	if (collectionUri && destinationObject && (!resource.isCollection || !isCollectionObject(destinationObject))) {
		return createTextResponse('conflict');
	}
	// 保留 Overwrite: F 的 412；已知源不完整时不要再递归扫描整个目标。
	if (moveSource?.pendingMove) return createTextResponse('conflict');
	let sourcePreconditionResponse = checkPreconditions(request, resource.object, resource.isCollection);
	if (sourcePreconditionResponse !== null) {
		return sourcePreconditionResponse;
	}
	let destinationPreconditionResponse = assertUnmodifiedSince(
		request,
		destinationObject ?? destinationCollection?.object ?? emptyCollection,
		'destination',
	);
	if (destinationPreconditionResponse !== null) {
		return destinationPreconditionResponse;
	}

	if (resource.isCollection && scan?.revealedCollection && !hasTrailingSlashPath(request))
		return createTextResponse('conflict');
	if (shallow && !resource.object) return createTextResponse('notFound');
	// 只有集合传输或 MOVE 覆盖旧式实体目录才涉及递归清理。普通文件使用单键 PUT 替换。
	let overwriteKeys =
		destinationExists && (resource.isCollection || (move && isCollectionObject(destinationObject)))
			? await collectOverwriteKeys(request, bucket, sidecarConfig, destinationTarget, destinationObject)
			: undefined;
	if (overwriteKeys instanceof Response) return overwriteKeys;

	if (!resource.isCollection) {
		if (!resource.object) return createTextResponse('notFound');
		// 不递归收集或清理空目录；替换范围严格限制为刚刚核验的一个 sidecar。
		let replaced = emptyCollection ? new Set([emptyCollection.key]) : overwriteKeys;
		let result = await transferFile(bucket, resource.object, destination, sidecarConfig, scan, replaced);
		return result instanceof Response
			? result
			: transferCompletedResponse(destinationExists, destination, false, result);
	}

	try {
		let transferred = await transferDirectoryResources(
			bucket,
			resourcePath,
			destination,
			move
				? (object, targetKey) =>
						rewriteLockRoots(getPreservedCustomMetadata(object.customMetadata), targetKey, isCollectionObject(object))
				: (object) => stripLockMetadata(object.customMetadata),
			sidecarConfig,
			{
				deleteSource: move,
				includeDescendants: !shallow,
				moveSource,
				overwriteKeys,
				mapSidecar: move
					? (sidecar, path) => ({
							...sidecar,
							locks: sidecar.locks?.map((lock) => ({
								...lock,
								root: getResourceHref(path, sidecar.kind === 'directory'),
							})),
						})
					: stripSidecarLocks,
			},
		);
		return transferred
			? transferCompletedResponse(destinationExists, destination, true)
			: createTextResponse('notFound');
	} catch (error) {
		if (error instanceof DirectoryTransferConflictError) return createTextResponse('conflict');
		throw error;
	}
}
