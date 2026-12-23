import { getResourceHref, makeResourcePath } from '../../domain/path';
import {
	listCollectionChildren,
	listCollectionDescendants,
	resolveResource,
	withFileSidecarMetadata,
} from '../../domain/storage';
import { PROPFIND_MAX_ENTRIES } from '../../shared/constants';
import { DEFAULT_SIDECAR_CONFIG } from '../../shared/sidecar';
import type { DeadProperty, PropfindRequest } from '../../shared/types';
import type { SidecarConfig } from '../../shared/types';
import {
	escapeXml,
	fromR2Object,
	getDeadProperties,
	getDeadProperty,
	getLivePropertyValue,
	parsePropfindRequest,
	renderDavProperty,
	renderPropertyElement,
	renderPropstat,
} from '../xml';
import { createTextResponse, normalizeDepthHeader, readXmlBodyWithLimit, xmlResponse } from '../responses';
import { renderEmptyRequestedProperty } from './property-shared';

type PropfindProperties = {
	okProperties: string[];
	missingProperties: string[];
};

type PropfindResource = {
	key: string;
	object: R2Object | null;
	isCollection: boolean;
};

function getPropfindProperties(
	resourceKey: string,
	object: R2Object | null,
	propfindRequest: PropfindRequest,
): PropfindProperties {
	let deadProperties = getDeadProperties(object?.customMetadata);
	let liveProperties = Object.entries(fromR2Object(object, resourceKey)).flatMap(([key, value]) =>
		value === undefined ? [] : [renderDavProperty(key, value)],
	);

	let okProperties: string[] = [];
	let missingProperties: string[] = [];

	switch (propfindRequest.mode) {
		case 'allprop': {
			okProperties = [...liveProperties, ...deadProperties.map(renderPropertyElement)];
			break;
		}
		case 'propname': {
			okProperties = [
				...Object.entries(fromR2Object(object, resourceKey)).flatMap(([key, value]) =>
					value === undefined ? [] : [renderDavProperty(key, '')],
				),
				...deadProperties.map(renderEmptyRequestedProperty),
			];
			break;
		}
		case 'prop': {
			for (const property of propfindRequest.properties) {
				let liveValue = getLivePropertyValue(object, property, resourceKey);
				if (liveValue !== undefined) {
					okProperties.push(renderDavProperty(property.localName, liveValue));
					continue;
				}

				let deadProperty = getDeadProperty(object?.customMetadata, property.namespaceURI, property.localName);
				if (deadProperty !== null) {
					okProperties.push(renderPropertyElement(deadProperty));
				} else {
					missingProperties.push(renderEmptyRequestedProperty(property));
				}
			}
			break;
		}
	}

	return { okProperties, missingProperties };
}

function generatePropfindResponse(resource: PropfindResource, propfindRequest: PropfindRequest): string {
	let href = getResourceHref(resource.key, resource.isCollection);
	let { okProperties, missingProperties } = getPropfindProperties(resource.key, resource.object, propfindRequest);
	return `
	<response>
		<href>${escapeXml(href)}</href>${renderPropstat('HTTP/1.1 200 OK', okProperties)}${renderPropstat('HTTP/1.1 404 Not Found', missingProperties)}
	</response>`;
}

function buildMultiStatusXml(responses: string[]): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:">${responses.join('')}
</multistatus>
`;
}

async function listPropfindResponses(
	bucket: R2Bucket,
	resourcePath: string,
	propfindRequest: PropfindRequest,
	isRecursive: boolean,
	sidecarConfig: SidecarConfig,
	maxEntries: number,
): Promise<{ responses: string[]; truncated: boolean }> {
	let responses: string[] = [];
	let iterator = isRecursive
		? listCollectionDescendants(bucket, resourcePath, sidecarConfig, maxEntries)
		: listCollectionChildren(bucket, resourcePath, sidecarConfig);
	for await (let entry of iterator) {
		if (responses.length >= maxEntries) {
			return { responses, truncated: true };
		}
		responses.push(generatePropfindResponse(entry, propfindRequest));
	}

	return { responses, truncated: false };
}

async function resolvePropfindDepthResponses(
	bucket: R2Bucket,
	resourcePath: string,
	propfindRequest: PropfindRequest,
	depth: string,
	sidecarConfig: SidecarConfig,
	maxEntries: number,
): Promise<{ responses: string[]; truncated: boolean } | null> {
	let depthHandlers: Record<string, () => Promise<{ responses: string[]; truncated: boolean }>> = {
		'0': async () => ({ responses: [], truncated: false }),
		'1': async () => listPropfindResponses(bucket, resourcePath, propfindRequest, false, sidecarConfig, maxEntries),
		infinity: async () => listPropfindResponses(bucket, resourcePath, propfindRequest, true, sidecarConfig, maxEntries),
	};
	let depthHandler = depthHandlers[normalizeDepthHeader(depth) ?? ''];
	if (depthHandler === undefined) {
		return null;
	}

	return depthHandler();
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

	let resolved = await resolveResource(bucket, resourcePath, sidecarConfig);
	if (resolved === null) {
		return createTextResponse('notFound');
	}

	let responses: string[] = [];
	let isCollection = resolved.isCollection;
	let responseObject = await withFileSidecarMetadata(bucket, resolved.object, sidecarConfig);
	responses.push(
		generatePropfindResponse(
			{
				key: resourcePath,
				object: responseObject,
				isCollection: resolved.isCollection,
			},
			propfindRequest,
		),
	);

	if (isCollection) {
		let depth = request.headers.get('Depth') ?? 'infinity';
		let depthResponses = await resolvePropfindDepthResponses(
			bucket,
			resourcePath,
			propfindRequest,
			depth,
			sidecarConfig,
			PROPFIND_MAX_ENTRIES,
		);
		if (depthResponses === null) {
			return createTextResponse('badRequest');
		}
		if (depthResponses.truncated) {
			return new Response('PROPFIND result exceeds maximum number of entries', { status: 507 });
		}
		responses.push(...depthResponses.responses);
	}

	return xmlResponse(buildMultiStatusXml(responses));
}
