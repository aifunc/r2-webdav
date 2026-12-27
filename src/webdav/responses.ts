import { DAV_CLASS, SUPPORT_METHODS } from '../shared/constants';
import { MAX_XML_BODY_BYTES } from '../shared/property-xml.js';
import {
	getResourceHref,
	hasConflictingCollectionDestination,
	isReservedWebdavNamespace,
	parseDestinationPath,
} from '../domain/path';
import type { SidecarConfig } from '../shared/types';
import { DEFAULT_SIDECAR_CONFIG } from '../shared/sidecar';

export type DestinationTarget = {
	header: string;
	path: string;
};
type ResponseTemplateName = keyof typeof RESPONSE_TEMPLATES;

const RESPONSE_TEMPLATES = {
	badRequest: {
		body: 'Bad Request',
		status: 400,
	},
	notFound: {
		body: 'Not Found',
		status: 404,
	},
	forbidden: {
		body: 'Forbidden',
		status: 403,
	},
	methodNotAllowed: {
		body: 'Method Not Allowed',
		status: 405,
	},
	conflict: {
		body: 'Conflict',
		status: 409,
	},
	lengthRequired: {
		body: 'Length Required',
		status: 411,
	},
	preconditionFailed: {
		body: 'Precondition Failed',
		status: 412,
	},
	payloadTooLarge: {
		body: 'Payload Too Large',
		status: 413,
	},
	unavailable: {
		body: 'Service Unavailable',
		status: 503,
	},
	unsupportedMediaType: {
		body: 'Unsupported Media Type',
		status: 415,
	},
	locked: {
		body: 'Locked',
		status: 423,
	},
} as const;

export function createTextResponse(templateName: ResponseTemplateName): Response {
	return new Response(RESPONSE_TEMPLATES[templateName].body, {
		status: RESPONSE_TEMPLATES[templateName].status,
		headers:
			templateName === 'methodNotAllowed'
				? {
						Allow: SUPPORT_METHODS.join(', '),
						DAV: DAV_CLASS,
					}
				: undefined,
	});
}

export async function readXmlBodyWithLimit(request: Request): Promise<string | null> {
	let contentLength = Number(request.headers.get('Content-Length'));
	if (Number.isFinite(contentLength) && contentLength > MAX_XML_BODY_BYTES) {
		return null;
	}

	let reader = request.body?.getReader();
	if (reader === undefined) {
		let body = await request.text();
		return new TextEncoder().encode(body).byteLength > MAX_XML_BODY_BYTES ? null : body;
	}

	let received = 0;
	let chunks: Uint8Array[] = [];
	for (;;) {
		let { done, value } = await reader.read();
		if (done) {
			break;
		}
		if (value === undefined) {
			continue;
		}
		received += value.byteLength;
		if (received > MAX_XML_BODY_BYTES) {
			return null;
		}
		chunks.push(value);
	}

	let bytes = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

function streamXml(parts: Generator<string>): ReadableStream<Uint8Array> {
	let encoder = new TextEncoder();
	let pending = '';
	// 小响应通常一块即可；长清单从第二次拉取起合并更多条目。
	let chunkSize = 4096;
	return new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				let chunk = new Uint8Array(chunkSize);
				chunkSize = 32 * 1024;
				let used = 0;
				while (used < chunk.length) {
					if (!pending) {
						let part = parts.next();
						if (part.done) {
							if (used) controller.enqueue(chunk.subarray(0, used));
							controller.close();
							return;
						}
						pending = part.value;
					}
					// encodeInto 不拆开 UTF-8 码点；不足以容纳下一个字符时留待下一块。
					let { read, written } = encoder.encodeInto(pending, chunk.subarray(used));
					used += written;
					pending = pending.slice(read);
					if (pending) break;
				}
				controller.enqueue(chunk.subarray(0, used));
			},
			cancel() {
				pending = '';
				parts.return(undefined);
			},
		},
		{ highWaterMark: 0 },
	);
}

export function xmlResponse(
	body: string | Generator<string>,
	status: number = 207,
	headers: HeadersInit = {},
): Response {
	let responseHeaders = new Headers(headers);
	responseHeaders.set('Content-Type', 'application/xml; charset=utf-8');
	return new Response(typeof body === 'string' ? body : streamXml(body), {
		status,
		headers: responseHeaders,
	});
}

export function createdResponse(
	resourcePath: string,
	isCollection: boolean,
	body: BodyInit | null = '',
	headers: HeadersInit = {},
): Response {
	let responseHeaders = new Headers(headers);
	responseHeaders.set('Location', getResourceHref(resourcePath, isCollection));
	return new Response(body, {
		status: 201,
		headers: responseHeaders,
	});
}

export function transferCompletedResponse(
	destinationExists: boolean,
	destination: string,
	isCollection: boolean,
	headers: HeadersInit = {},
): Response {
	if (destinationExists) {
		return new Response(null, { status: 204, headers });
	}

	return createdResponse(destination, isCollection, '', headers);
}

export type NormalizedDepth = '0' | '1' | 'infinity';

export function normalizeDepthHeader(depth: string): NormalizedDepth | null {
	let normalized = depth.trim().toLowerCase();
	return normalized === '0' || normalized === '1' || normalized === 'infinity' ? normalized : null;
}

// RFC 4918 的 ABNF 字符串字面量按 RFC 5234 大小写不敏感，Overwrite 只接受 T/F。
export function parseOverwriteHeader(value: string | null): boolean | null {
	if (value === null) {
		return true;
	}
	let normalized = value.trim().toLowerCase();
	if (normalized === 't') {
		return true;
	}
	if (normalized === 'f') {
		return false;
	}
	return null;
}

export function resolveDestinationTarget(
	request: Request,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): DestinationTarget | Response {
	let destinationHeader = request.headers.get('Destination');
	if (destinationHeader === null) {
		return createTextResponse('badRequest');
	}

	let destination = parseDestinationPath(destinationHeader, request.url);
	if (
		destination === null ||
		isReservedWebdavNamespace(destination, sidecarConfig) ||
		hasConflictingCollectionDestination(resourcePath, destination)
	) {
		return createTextResponse('badRequest');
	}

	return {
		header: destinationHeader,
		path: destination,
	};
}
