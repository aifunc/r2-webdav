import { assertLockPermission, assertRecursiveDeletePermission, getPreservedCustomMetadata } from '../../domain/locks';
import {
	getCollectionPrefix,
	getParentPath,
	hasTrailingSlashPath,
	isCollectionObject,
	isReservedWebdavNamespace,
	makeResourcePath,
} from '../../domain/path';
import { getDirectorySidecarKey, putResourceSidecar, readResourceSidecarState } from '../../domain/directories';
import {
	deleteDirectorySidecars,
	deleteInBatches,
	hasCollectionResourceOrImplicit,
	protectFileRemoval,
	R2_DELETE_BATCH_SIZE,
	resolveResource,
} from '../../domain/storage';
import { DEFAULT_SIDECAR_CONFIG } from '../../shared/sidecar';
import type { SidecarConfig } from '../../shared/types';
import { createdResponse } from '../responses';
import {
	buildResourceVersionHeaders,
	checkPreconditions,
	httpDate,
	noContentResponse,
	createTextResponse,
	ensureParentCollectionResource,
} from './shared';

async function hasReadableBody(request: Request): Promise<boolean> {
	let reader = request.body?.getReader();
	if (reader === undefined) {
		return false;
	}
	let { done } = await reader.read();
	reader.releaseLock();
	return !done;
}

async function deleteListedObjects(bucket: R2Bucket, prefix: string, sidecarConfig: SidecarConfig): Promise<void> {
	let cursor: string | undefined = undefined;
	do {
		let r2Objects = await bucket.list({ prefix, cursor });
		let keys = r2Objects.objects
			.map((object) => object.key)
			.filter((key) => !isReservedWebdavNamespace(key, sidecarConfig));
		await deleteInBatches(bucket, keys);

		cursor = r2Objects.truncated ? r2Objects.cursor : undefined;
	} while (cursor !== undefined);
}

export async function handlePut(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<Response> {
	if (hasTrailingSlashPath(request)) {
		return createTextResponse('methodNotAllowed');
	}
	// PUT 只支持完整替换，不能把局部内容当作整个文件写入（RFC 9110 §14.5）。
	if (request.headers.has('Content-Range')) return createTextResponse('badRequest');
	let missingLength = request.body !== null && !request.headers.has('Content-Length');
	if (missingLength && request.headers.get('Transfer-Encoding')?.toLowerCase() === 'chunked') {
		return createTextResponse('lengthRequired');
	}

	let resourcePath = makeResourcePath(request);
	let davEtag: string | null | undefined;
	let lockResponse = await assertLockPermission(request, bucket, resourcePath, sidecarConfig, {
		membership: 'ifMissing',
		onEtagChecked: (etag) => {
			davEtag = etag;
		},
	});
	if (lockResponse !== null) {
		return lockResponse;
	}

	let resolved = await resolveResource(bucket, resourcePath, sidecarConfig);
	if (resolved?.isCollection) {
		return createTextResponse('conflict');
	}
	let existing = resolved?.object ?? null;
	if (davEtag !== undefined && davEtag !== (existing?.etag ?? null)) return createTextResponse('preconditionFailed');
	let preconditionResponse = checkPreconditions(request, existing);
	if (preconditionResponse !== null) {
		return preconditionResponse;
	}
	let parentResponse = await ensureParentCollectionResource(bucket, resourcePath, sidecarConfig);
	if (parentResponse !== null) {
		return parentResponse;
	}

	// HTTP 日期只精确到秒。写入时绑定刚刚验证的对象，不让 R2 按毫秒再判一次日期。
	let conditional =
		davEtag !== undefined ||
		request.headers.has('If-Match') ||
		request.headers.has('If-None-Match') ||
		httpDate(request.headers.get('If-Unmodified-Since')) !== null;
	let stored: R2Object | null;
	try {
		stored = await bucket.put(resourcePath, request.body ?? new Uint8Array(), {
			onlyIf: conditional ? (existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' }) : undefined,
			httpMetadata: request.headers,
			customMetadata: getPreservedCustomMetadata(existing?.customMetadata),
		});
	} catch (error) {
		// 无 Content-Length 的流也可能自带长度；只转换 workerd 明确拒绝未知长度的错误。
		if (
			missingLength &&
			error instanceof TypeError &&
			error.message.startsWith('Provided readable stream must have a known length')
		) {
			return createTextResponse('lengthRequired');
		}
		throw error;
	}
	if (stored === null) {
		return createTextResponse('preconditionFailed');
	}

	let headers = buildResourceVersionHeaders(stored);
	return existing === null ? new Response('', { status: 201, headers }) : noContentResponse(headers);
}

export async function handleDelete(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<Response> {
	let resourcePath = makeResourcePath(request);
	if (resourcePath === '') {
		return createTextResponse('forbidden');
	}

	// 只保留一个删除批次的键。超出后丢弃清单，等所有锁和前置条件通过再按页删除。
	let keys: string[] | undefined = [];
	let scan = await assertRecursiveDeletePermission(request, bucket, resourcePath, sidecarConfig, {
		onDescendant(key) {
			if (keys?.length === R2_DELETE_BATCH_SIZE) keys = undefined;
			else keys?.push(key);
		},
	});
	if (scan instanceof Response) return scan;

	let resolved = await resolveResource(bucket, resourcePath, sidecarConfig, scan);
	if (resolved === null || (!resolved.isCollection && hasTrailingSlashPath(request))) {
		return createTextResponse('notFound');
	}
	let preconditionResponse = checkPreconditions(request, resolved.object, resolved.isCollection);
	if (preconditionResponse !== null) {
		return preconditionResponse;
	}
	if (!resolved.isCollection) {
		let key = getDirectorySidecarKey(resourcePath, sidecarConfig);
		let state = await readResourceSidecarState(bucket, key);
		await protectFileRemoval(bucket, resourcePath, sidecarConfig, scan, state);
		await bucket.delete(state.sidecar?.kind === 'file' ? [resourcePath, key] : resourcePath);
		return noContentResponse();
	}
	if (scan.revealedCollection && !hasTrailingSlashPath(request)) return createTextResponse('conflict');

	if (keys) {
		let ownKey = getDirectorySidecarKey(resourcePath, sidecarConfig);
		if ((await readResourceSidecarState(bucket, ownKey)).exists) keys.push(ownKey);
	} else {
		await deleteListedObjects(bucket, getCollectionPrefix(resourcePath), sidecarConfig);
		await deleteDirectorySidecars(bucket, resourcePath, sidecarConfig);
		keys = [];
	}
	if (isCollectionObject(await bucket.head(resourcePath))) keys.push(resourcePath);
	await deleteInBatches(bucket, keys);
	return noContentResponse();
}

export async function handleMkcol(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<Response> {
	let declaredBodyLength = request.headers.get('Content-Length');
	if (declaredBodyLength !== null ? Number(declaredBodyLength) > 0 : await hasReadableBody(request)) {
		return createTextResponse('unsupportedMediaType');
	}

	let resourcePath = makeResourcePath(request);
	let lockResponse = await assertLockPermission(request, bucket, resourcePath, sidecarConfig, { membership: 'always' });
	if (lockResponse !== null) {
		return lockResponse;
	}

	let resolved = await resolveResource(bucket, resourcePath, sidecarConfig);
	if (resolved !== null) {
		return createTextResponse('methodNotAllowed');
	}

	let parentPath = getParentPath(resourcePath);
	if (!(await hasCollectionResourceOrImplicit(bucket, parentPath, sidecarConfig))) {
		return createTextResponse('conflict');
	}

	await putResourceSidecar(bucket, getDirectorySidecarKey(resourcePath, sidecarConfig), {
		kind: 'directory',
		uploaded: new Date(),
	});
	return createdResponse(resourcePath, true);
}
