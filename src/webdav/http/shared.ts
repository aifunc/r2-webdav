import { getParentPath } from '../../domain/path';
import { hasCollectionResourceOrImplicit } from '../../domain/storage';
import { DEFAULT_SIDECAR_CONFIG } from '../../shared/sidecar';
import type { SidecarConfig } from '../../shared/types';

import { createTextResponse } from '../responses';
export { createTextResponse };

export function noContentResponse(headers: HeadersInit = {}): Response {
	return new Response(null, { status: 204, headers });
}

export function buildResourceVersionHeaders(
	resource: Pick<R2Object, 'etag' | 'httpEtag' | 'uploaded'> | Pick<R2ObjectBody, 'etag' | 'httpEtag' | 'uploaded'>,
): Headers {
	let headers = new Headers();
	headers.set('ETag', resource.httpEtag || `"${resource.etag}"`);
	headers.set('Last-Modified', resource.uploaded.toUTCString());
	return headers;
}

export function httpDate(value: string | null): number | null {
	// Date.parse 还接受数字、ISO 时间等非 HTTP 日期；只接受 HTTP 的三种日期形式。
	if (
		!value ||
		!/^(?:[a-z]{3}, \d{2} [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT|[a-z]+, \d\d-[a-z]{3}-\d\d \d\d:\d\d:\d\d GMT|[a-z]{3} [a-z]{3} [ \d]\d \d\d:\d\d:\d\d \d{4})$/i.test(
			value,
		)
	)
		return null;
	let timestamp = Date.parse(/GMT$/i.test(value) ? value : `${value} GMT`);
	return Number.isFinite(timestamp) ? timestamp : null;
}

export function assertUnmodifiedSince(
	request: Request,
	resource: { uploaded: Date } | null,
	scope: 'request' | 'destination' = 'request',
): Response | null {
	// If-Match 只约束请求 URI，不能取消 COPY/MOVE 独立的目标日期保护。
	if (!resource || (scope === 'request' && request.headers.has('If-Match'))) return null;
	let threshold = httpDate(request.headers.get('If-Unmodified-Since'));
	return threshold !== null && resource.uploaded.getTime() >= threshold + 1000
		? createTextResponse('preconditionFailed')
		: null;
}

// RFC 9110 §8.8.3：合法标签内部可以有逗号。验证整个列表，不能从非法字段中截取匹配项。
const ENTITY_TAG = /(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"/g;
const ENTITY_TAG_LIST = new RegExp(`^${ENTITY_TAG.source}(?:[ \\t]*,[ \\t]*${ENTITY_TAG.source})*$`);

export function validTagList(value: string | null): boolean {
	return value === null || value === '*' || ENTITY_TAG_LIST.test(value);
}

function matchesTag(value: string, resource: R2Object, weak: boolean): boolean {
	if (value === '*') return true;
	if (!resource.httpEtag && resource.etag === undefined) return false;
	let etag = resource.httpEtag || `"${resource.etag}"`;
	return (value.match(ENTITY_TAG) ?? []).some((tag) => tag === etag || (weak && tag === `W/${etag}`));
}

export function assertIfMatch(request: Request, resource: R2Object | null, isCollection = false): Response | null {
	let match = request.headers.get('If-Match');
	// 集合可以没有标记对象；只有通配符按逻辑存在性匹配，具体标签仍须来自对象。
	if (match === null || (isCollection && match === '*')) return null;
	if (!validTagList(match)) return createTextResponse('badRequest');
	return resource && matchesTag(match, resource, false) ? null : createTextResponse('preconditionFailed');
}

// RFC 9110 §13.2.2：先判断写入前提，再决定是否可以复用缓存，最后才处理 Range。
export function checkPreconditions(request: Request, resource: R2Object | null, isCollection = false): Response | null {
	let failed = assertIfMatch(request, resource, isCollection) ?? assertUnmodifiedSince(request, resource);
	let read = request.method === 'GET' || request.method === 'HEAD';
	let noneMatch = request.headers.get('If-None-Match');
	if (!validTagList(noneMatch)) failed = createTextResponse('badRequest');
	if (failed) return request.method === 'HEAD' ? new Response(null, { status: failed.status }) : failed;
	// 隐式集合没有实体对象，但不是可用 If-None-Match: * 新建的空路径。
	if (!resource) return isCollection && noneMatch === '*' ? createTextResponse('preconditionFailed') : null;
	if (noneMatch !== null) {
		if (!matchesTag(noneMatch, resource, true)) return null;
		if (!read) return createTextResponse('preconditionFailed');
	} else {
		let modifiedSince = read ? httpDate(request.headers.get('If-Modified-Since')) : null;
		if (modifiedSince === null || resource.uploaded.getTime() >= modifiedSince + 1000) return null;
	}
	return new Response(null, { status: 304, headers: buildResourceVersionHeaders(resource) });
}

export async function ensureParentCollectionResource(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<Response | null> {
	let parentPath = getParentPath(resourcePath);
	if (parentPath === '' || (await hasCollectionResourceOrImplicit(bucket, parentPath, sidecarConfig))) {
		return null;
	}

	return createTextResponse('conflict');
}
