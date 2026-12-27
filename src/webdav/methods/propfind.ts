import { getLockDetails, readLockChain } from '../../domain/locks';
import { getParentPath, getResourceHref, makeResourcePath } from '../../domain/path';
import {
	CollectionLimitExceededError,
	type ListedResource,
	readResourceListing,
	resolveResource,
	resolveVirtualCollection,
	withFileSidecarMetadata,
} from '../../domain/storage';
import { DAV_NAMESPACE, PROPFIND_MAX_ENTRIES } from '../../shared/constants';
import { DEFAULT_SIDECAR_CONFIG } from '../../shared/sidecar';
import type { LockDetails, PropfindRequest, SidecarConfig } from '../../shared/types';
import {
	escapeXml,
	getDeadProperties,
	getDeadProperty,
	getLivePropertyValue,
	parsePropfindRequest,
	renderDavProperty,
	renderPropertyElement,
	renderLiveProperties,
	renderPropstat,
} from '../xml';
import { createTextResponse, normalizeDepthHeader, readXmlBodyWithLimit, xmlResponse } from '../responses';
import { isProtectedProperty, renderEmptyRequestedProperty } from './property-shared';

type PropfindProperties = {
	okProperties: string[];
	missingProperties: string[];
};

type ResourceLocks = (resource: ListedResource, href: string) => LockDetails[];

async function prepareLockDiscovery(bucket: R2Bucket, path: string, config: SidecarConfig): Promise<ResourceLocks> {
	// 只补读清单范围以外的祖先；目录自身和后代均已按资源类型合并 sidecar。
	let outside: LockDetails[] = [];
	for (let ancestor of await readLockChain(bucket, path, config, true)) {
		for (let lock of ancestor.locks) {
			if (lock.depth === 'infinity') outside.push({ ...lock, root: getResourceHref(ancestor.resourcePath, true) });
		}
	}
	let collections = new Map<string, LockDetails[]>();
	if (outside.length) collections.set(getParentPath(path), outside);
	// 根先输出，递归清单按路径排序，父目录必在子项前。隐式目录也要传递祖先锁。
	return ({ key, object, isCollection }, href) => {
		let inherited = collections.size ? collections.get(getParentPath(key)) : undefined;
		let local = getLockDetails(object?.customMetadata);
		for (let lock of local) lock.root = href;
		let locks = inherited ? (local.length ? local.concat(inherited) : inherited) : local;
		if (isCollection && locks.length) {
			collections.set(key, local.length ? locks.filter((lock) => lock.depth === 'infinity') : locks);
		}
		return locks;
	};
}

function getPropfindProperties(
	resourceKey: string,
	object: R2Object | null,
	propfindRequest: PropfindRequest,
	locks?: LockDetails[],
): PropfindProperties {
	let okProperties: string[] = [];
	let missingProperties: string[] = [];

	switch (propfindRequest.mode) {
		case 'allprop':
		case 'propname': {
			let namesOnly = propfindRequest.mode === 'propname';
			let overrides: Set<string> | undefined;
			for (let property of getDeadProperties(object?.customMetadata)) {
				if (isProtectedProperty(property)) continue;
				if (property.namespaceURI === DAV_NAMESPACE) (overrides ??= new Set()).add(property.localName);
				okProperties.push(namesOnly ? renderEmptyRequestedProperty(property) : renderPropertyElement(property));
			}
			let live = renderLiveProperties(object, resourceKey, namesOnly, overrides, locks);
			okProperties = okProperties.length ? live.concat(okProperties) : live;
			break;
		}
		case 'prop': {
			for (const property of propfindRequest.properties) {
				let stored = isProtectedProperty(property)
					? null
					: getDeadProperty(object?.customMetadata, property.namespaceURI, property.localName);
				if (stored !== null) {
					okProperties.push(renderPropertyElement(stored));
					continue;
				}

				let liveValue = getLivePropertyValue(object, property, resourceKey, locks);
				if (liveValue !== undefined) {
					okProperties.push(renderDavProperty(property.localName, liveValue));
				} else {
					missingProperties.push(renderEmptyRequestedProperty(property));
				}
			}
			break;
		}
	}

	return { okProperties, missingProperties };
}

function generatePropfindResponse(
	resource: ListedResource,
	propfindRequest: PropfindRequest,
	locksFor?: ResourceLocks,
): string {
	let href = getResourceHref(resource.key, resource.isCollection);
	let locks = locksFor?.(resource, href);
	let { okProperties, missingProperties } = getPropfindProperties(
		resource.key,
		resource.object,
		propfindRequest,
		locks,
	);
	return `
	<response>
		<href>${escapeXml(href)}</href>${renderPropstat('HTTP/1.1 200 OK', okProperties)}${renderPropstat('HTTP/1.1 404 Not Found', missingProperties)}
	</response>`;
}

function* renderMultiStatus(
	remaining: ListedResource[],
	request: PropfindRequest,
	locksFor?: ResourceLocks,
): Generator<string> {
	yield '<?xml version="1.0" encoding="utf-8"?>\n<multistatus xmlns="DAV:">';
	while (remaining.length) yield generatePropfindResponse(remaining.pop()!, request, locksFor);
	yield '\n</multistatus>\n';
}

export async function handlePropfind(
	request: Request,
	bucket: R2Bucket,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<Response> {
	let resourcePath = makeResourcePath(request);
	let body = await readXmlBodyWithLimit(request);
	if (body === null) {
		return createTextResponse('payloadTooLarge');
	}
	let propfindRequest = parsePropfindRequest(body);
	if (propfindRequest === null) {
		return createTextResponse('badRequest');
	}

	let depth = normalizeDepthHeader(request.headers.get('Depth') ?? 'infinity');
	let needsLocks =
		propfindRequest.mode === 'allprop' ||
		(propfindRequest.mode === 'prop' &&
			propfindRequest.properties.some((p) => p.namespaceURI === DAV_NAMESPACE && p.localName === 'lockdiscovery'));
	let objectOnly =
		propfindRequest.mode === 'prop' && !needsLocks && propfindRequest.properties.every(isProtectedProperty);
	let resolved;
	let entries: Iterable<ListedResource> = [];
	if (depth === '1' || depth === 'infinity') {
		try {
			resolved = await readResourceListing(bucket, resourcePath, sidecarConfig, {
				recursive: depth === 'infinity',
				maxEntries: PROPFIND_MAX_ENTRIES,
				projection: objectOnly ? 'object' : 'full',
			});
			if (resolved) entries = resolved.entries;
		} catch (error) {
			if (error instanceof CollectionLimitExceededError) {
				return new Response('PROPFIND result exceeds maximum number of entries', { status: 507 });
			}
			throw error;
		}
	} else {
		resolved = await resolveResource(bucket, resourcePath, sidecarConfig);
	}
	if (!resolved) return createTextResponse('notFound');
	if (resolved.isCollection && depth === null) return createTextResponse('badRequest');
	let object = resolved.object;
	if (depth === '0' && resourcePath === '') object = await resolveVirtualCollection(bucket, '', sidecarConfig);
	if (!resolved.isCollection && !objectOnly) object = await withFileSidecarMetadata(bucket, object, sidecarConfig);
	let locksFor = needsLocks ? await prepareLockDiscovery(bucket, resourcePath, sidecarConfig) : undefined;
	// 条数限制及存储读取必须先完成，不能在发出 207 后才发现应返回 507。
	// 反向保存清单引用，按原序逐项弹出，避免慢客户端一直占用已渲染的属性。
	let remaining = [...entries].reverse();
	remaining.push({ key: resourcePath, object, isCollection: resolved.isCollection });
	return xmlResponse([...renderMultiStatus(remaining, propfindRequest, locksFor)].join(''));
}
