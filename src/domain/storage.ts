import { DEAD_PROPERTY_PREFIX, DIRECTORY_TRANSFER_CONCURRENCY } from '../shared/constants';
import { DEFAULT_SIDECAR_CONFIG, getSidecarPrefix } from '../shared/sidecar';
import {
	getDirectorySidecarKey,
	isDirectorySidecarKey,
	legacyMarkerToSidecar,
	mergeFileMetadata,
	parseInlineResourceSidecar,
	parseResourceSidecar,
	putResourceSidecar,
	readDirectorySidecarState,
	readFileSidecarState,
	readResourceSidecarState,
	readLegacyDirectoryMarker,
	stripFileMetadata,
} from './directories';
import { stripLockMetadata, withLockMetadata } from './locks';
import {
	getCollectionPrefix,
	isCollectionObject,
	isReservedWebdavNamespace,
	isSameOrDescendantPath,
	joinResourcePath,
	getParentPath,
	trimTrailingSlash,
} from './path';
import type { DirectorySidecar, ResourceSidecar, SidecarConfig } from '../shared/types';

const DIRECTORY_SIDECAR_SUFFIX = '.json';
const LIST_RETRYABLE_ERROR_FRAGMENT = 'Unspecified error (0)';
const MAX_BUCKET_LIST_ATTEMPTS = 2;

export type ListedResource = {
	key: string;
	object: R2Object | null;
	isCollection: boolean;
};

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isRetryableBucketListError(error: unknown): boolean {
	return getErrorMessage(error).includes(LIST_RETRYABLE_ERROR_FRAGMENT);
}

async function listBucket(
	bucket: R2Bucket,
	options: R2ListOptions,
	context: string,
): Promise<Awaited<ReturnType<R2Bucket['list']>>> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await bucket.list(options);
		} catch (error) {
			console.error('R2 list failed', {
				attempt,
				context,
				cursor: options.cursor ?? null,
				delimiter: options.delimiter ?? null,
				error: getErrorMessage(error),
				prefix: options.prefix ?? '',
			});
			if (attempt >= MAX_BUCKET_LIST_ATTEMPTS || !isRetryableBucketListError(error)) {
				throw error;
			}
		}
	}
}

function getDirectorySidecarRoot(sidecarConfig: SidecarConfig): string {
	return `${getSidecarPrefix(sidecarConfig)}/`;
}

function addListedResource(entries: Map<string, ListedResource>, entry: ListedResource): void {
	let existing = entries.get(entry.key);
	if (existing?.object) {
		return;
	}
	if (entry.object !== null) {
		entries.set(entry.key, entry);
		return;
	}
	if (!existing) {
		entries.set(entry.key, entry);
	}
}

function mergeListedSidecarEntry(
	entries: Map<string, ListedResource>,
	resourcePath: string,
	sidecarResult: { exists: boolean; sidecar?: ResourceSidecar; uploaded?: Date },
): void {
	if (!sidecarResult.exists) {
		return;
	}
	let sidecar = sidecarResult.sidecar;
	let existing = entries.get(resourcePath);
	if (sidecar?.kind === 'file') {
		if (existing === undefined || existing.object === null || existing.isCollection) {
			return;
		}
		let customMetadata = mergeFileMetadata(existing.object.customMetadata, sidecar);
		entries.set(resourcePath, {
			...existing,
			object: { ...existing.object, customMetadata } as R2Object,
		});
		return;
	}
	if (existing?.object && existing.isCollection) {
		let directory = sidecar ?? { kind: 'directory' as const };
		let customMetadata = mergeDirectoryMetadata(existing.object.customMetadata, directory);
		let object = customMetadata ? ({ ...existing.object, customMetadata } as R2Object) : existing.object;
		entries.set(resourcePath, { key: resourcePath, object, isCollection: true });
		return;
	}
	if (existing !== undefined && existing.object !== null && !existing.isCollection) {
		return;
	}

	let directory = sidecar ?? { kind: 'directory' as const };
	let customMetadata = mergeDirectoryMetadata(undefined, directory);
	let object = customMetadata
		? createVirtualDirectoryObject(resourcePath, customMetadata, sidecarResult.uploaded)
		: null;
	addListedResource(entries, { key: resourcePath, object, isCollection: true });
}

function parseDirectorySidecarPath(key: string, sidecarConfig: SidecarConfig): string | null {
	let directorySidecarRoot = getDirectorySidecarRoot(sidecarConfig);
	if (!isDirectorySidecarKey(key, sidecarConfig) || !key.startsWith(directorySidecarRoot)) {
		return null;
	}
	return key.slice(directorySidecarRoot.length, -DIRECTORY_SIDECAR_SUFFIX.length);
}

function isDirectChildPath(parentPath: string, childPath: string): boolean {
	if (parentPath === '') {
		return childPath !== '' && !childPath.includes('/');
	}
	if (!childPath.startsWith(`${parentPath}/`)) {
		return false;
	}
	let remainder = childPath.slice(parentPath.length + 1);
	return remainder !== '' && !remainder.includes('/');
}

async function* listDirectorySidecarChildren(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
): AsyncGenerator<{
	resourcePath: string;
	sidecarKey: string;
	object: R2Object;
	sidecar: ResourceSidecar | undefined;
}> {
	let directorySidecarRoot = getDirectorySidecarRoot(sidecarConfig);
	let prefix = resourcePath === '' ? directorySidecarRoot : `${directorySidecarRoot}${resourcePath}/`;
	let cursor: string | undefined = undefined;
	do {
		let r2Objects = await listBucket(
			bucket,
			{
				prefix,
				delimiter: '/',
				cursor,
				include: ['customMetadata'],
			},
			'listDirectorySidecarChildren',
		);

		for (let object of r2Objects.objects) {
			let sidecarPath = parseDirectorySidecarPath(object.key, sidecarConfig);
			if (sidecarPath === null || !isDirectChildPath(resourcePath, sidecarPath)) {
				continue;
			}
			yield {
				resourcePath: sidecarPath,
				sidecarKey: object.key,
				object,
				sidecar: parseInlineResourceSidecar(object),
			};
		}

		if (r2Objects.truncated) {
			cursor = r2Objects.cursor;
		}
	} while (cursor !== undefined);
}

async function hasNonInternalDescendants(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
): Promise<boolean> {
	let prefix = getCollectionPrefix(resourcePath);
	for await (let object of listAll(bucket, prefix, true, [])) {
		if (!isReservedWebdavNamespace(object.key, sidecarConfig)) {
			return true;
		}
	}
	return false;
}

async function hasSidecarDescendants(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
): Promise<boolean> {
	let directorySidecarRoot = getDirectorySidecarRoot(sidecarConfig);
	let prefix = resourcePath === '' ? directorySidecarRoot : `${directorySidecarRoot}${resourcePath}/`;
	for await (let object of listAll(bucket, prefix, true, [])) {
		if (isDirectorySidecarKey(object.key, sidecarConfig)) {
			return true;
		}
	}
	return false;
}

async function readDirectorySidecar(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
): Promise<{ exists: boolean; sidecar: DirectorySidecar | undefined; uploaded: Date | undefined }> {
	return readDirectorySidecarState(bucket, getDirectorySidecarKey(resourcePath, sidecarConfig));
}

async function* listDirectorySidecarEntries(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
): AsyncGenerator<{
	resourcePath: string;
	sidecarKey: string;
	object: R2Object;
	sidecar: ResourceSidecar | undefined;
}> {
	let directorySidecarRoot = getDirectorySidecarRoot(sidecarConfig);
	let prefix = resourcePath === '' ? directorySidecarRoot : `${directorySidecarRoot}${resourcePath}`;
	for await (let object of listAll(bucket, prefix, true, ['customMetadata'])) {
		let sidecarPath = parseDirectorySidecarPath(object.key, sidecarConfig);
		if (sidecarPath === null || !isSameOrDescendantPath(resourcePath, sidecarPath)) {
			continue;
		}
		yield {
			resourcePath: sidecarPath,
			sidecarKey: object.key,
			object,
			sidecar: parseInlineResourceSidecar(object),
		};
	}
}

function getTransferTargetDirectoryPath(sourcePath: string, destination: string, entryPath: string): string {
	if (entryPath === sourcePath) {
		return destination;
	}
	if (sourcePath === '') {
		return joinResourcePath(destination, entryPath);
	}
	return joinResourcePath(destination, entryPath.slice(sourcePath.length + 1));
}

async function writeDirectorySidecar(
	bucket: R2Bucket,
	resourcePath: string,
	sidecar: ResourceSidecar,
	sidecarConfig: SidecarConfig,
): Promise<void> {
	await putResourceSidecar(bucket, getDirectorySidecarKey(resourcePath, sidecarConfig), sidecar);
}

function stripDeadProperties(metadata: Record<string, string>): Record<string, string> {
	for (const key of Object.keys(metadata)) {
		if (key.startsWith(DEAD_PROPERTY_PREFIX)) {
			delete metadata[key];
		}
	}
	return metadata;
}

function mergeDirectoryMetadata(
	baseMetadata: Record<string, string> | undefined,
	directory: DirectorySidecar | undefined,
): Record<string, string> | undefined {
	if (directory === undefined) {
		return baseMetadata;
	}

	let metadata = baseMetadata ? { ...baseMetadata } : {};
	metadata.resourcetype = '<collection />';
	metadata = stripDeadProperties(metadata);
	metadata = stripLockMetadata(metadata);

	if (directory.props !== undefined) {
		for (const [key, property] of Object.entries(directory.props)) {
			metadata[key] = JSON.stringify(property);
		}
	}

	if (directory.locks !== undefined) {
		metadata = withLockMetadata(metadata, directory.locks);
	}

	return metadata;
}

function createVirtualDirectoryObject(
	key: string,
	customMetadata: Record<string, string>,
	uploaded: Date | undefined,
): R2Object {
	return {
		key,
		size: 0,
		uploaded: uploaded ?? new Date(0),
		httpMetadata: {},
		customMetadata,
	} as R2Object;
}

async function resolveVirtualCollection(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
): Promise<R2Object | null> {
	let sidecarResult = await readDirectorySidecar(bucket, resourcePath, sidecarConfig);
	if (sidecarResult.exists) {
		let directoryMetadata = mergeDirectoryMetadata(undefined, sidecarResult.sidecar ?? { kind: 'directory' });
		if (directoryMetadata !== undefined) {
			return createVirtualDirectoryObject(resourcePath, directoryMetadata, sidecarResult.uploaded);
		}
		return createVirtualDirectoryObject(resourcePath, { resourcetype: '<collection />' }, sidecarResult.uploaded);
	}

	return null;
}

export async function* listAll(
	bucket: R2Bucket,
	prefix: string,
	isRecursive: boolean = false,
	include: R2ListOptions['include'] = ['httpMetadata', 'customMetadata'],
) {
	let cursor: string | undefined = undefined;
	do {
		let r2Objects = await listBucket(
			bucket,
			{
				prefix,
				delimiter: isRecursive ? undefined : '/',
				cursor,
				include,
			},
			'listAll',
		);

		for (let object of r2Objects.objects) {
			yield object;
		}

		if (r2Objects.truncated) {
			cursor = r2Objects.cursor;
		}
	} while (cursor !== undefined);
}

export async function* listCollectionChildren(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): AsyncGenerator<ListedResource> {
	let entries = new Map<string, ListedResource>();
	let prefix = getCollectionPrefix(resourcePath);
	let cursor: string | undefined = undefined;
	do {
		let r2Objects = await listBucket(
			bucket,
			{
				prefix,
				delimiter: '/',
				cursor,
				include: ['httpMetadata', 'customMetadata'],
			},
			'listCollectionChildren',
		);

		for (let object of r2Objects.objects) {
			if (isReservedWebdavNamespace(object.key, sidecarConfig)) {
				continue;
			}
			addListedResource(entries, { key: object.key, object, isCollection: isCollectionObject(object) });
		}

		for (let childPrefix of r2Objects.delimitedPrefixes ?? []) {
			let childPath = trimTrailingSlash(childPrefix);
			if (childPath === '' || isReservedWebdavNamespace(childPath, sidecarConfig)) {
				continue;
			}
			addListedResource(entries, { key: childPath, object: null, isCollection: true });
		}

		if (r2Objects.truncated) {
			cursor = r2Objects.cursor;
		}
	} while (cursor !== undefined);

	let sidecarChildren: {
		resourcePath: string;
		sidecarKey: string;
		object: R2Object;
		sidecar: ResourceSidecar | undefined;
	}[] = [];
	for await (let sidecarEntry of listDirectorySidecarChildren(bucket, resourcePath, sidecarConfig)) {
		if (isReservedWebdavNamespace(sidecarEntry.resourcePath, sidecarConfig)) {
			continue;
		}
		sidecarChildren.push(sidecarEntry);
	}
	let sidecarStates = await Promise.all(
		sidecarChildren.map((entry) => {
			if (entry.sidecar !== undefined) {
				return {
					exists: true,
					sidecar: entry.sidecar,
					etag: entry.object.etag,
					uploaded: entry.sidecar.uploaded ?? entry.object.uploaded,
				};
			}
			return readResourceSidecarState(bucket, entry.sidecarKey);
		}),
	);
	for (let index = 0; index < sidecarChildren.length; index++) {
		let sidecarEntry = sidecarChildren[index];
		let sidecarResult = sidecarStates[index];
		mergeListedSidecarEntry(entries, sidecarEntry.resourcePath, sidecarResult);
	}

	for (let entry of entries.values()) {
		yield entry;
	}
}

export async function* listCollectionDescendants(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	maxEntries: number = Number.POSITIVE_INFINITY,
): AsyncGenerator<ListedResource> {
	let entries = new Map<string, ListedResource>();
	let reachableCollections = new Set<string>();
	let limit = Number.isFinite(maxEntries) ? maxEntries + 1 : Number.POSITIVE_INFINITY;
	let collectionPrefix = getCollectionPrefix(resourcePath);
	let reachedLimit = false;

	let hasFileAncestor = (key: string): boolean => {
		let remainder = key.slice(collectionPrefix.length);
		let searchFrom = 0;
		for (;;) {
			let slash = remainder.indexOf('/', searchFrom);
			if (slash === -1) {
				return false;
			}
			let ancestor = collectionPrefix + remainder.slice(0, slash);
			let entry = entries.get(ancestor);
			if (entry?.object && !entry.isCollection) {
				return true;
			}
			searchFrom = slash + 1;
		}
	};

	let addImplicitAncestors = (key: string): void => {
		let remainder = key.slice(collectionPrefix.length);
		let searchFrom = 0;
		for (;;) {
			let slash = remainder.indexOf('/', searchFrom);
			if (slash === -1) {
				return;
			}
			let ancestor = collectionPrefix + remainder.slice(0, slash);
			if (!entries.has(ancestor)) {
				entries.set(ancestor, { key: ancestor, object: null, isCollection: true });
				reachableCollections.add(ancestor);
				if (entries.size >= limit) {
					reachedLimit = true;
					return;
				}
			}
			searchFrom = slash + 1;
		}
	};

	for await (let object of listAll(bucket, collectionPrefix, true, ['httpMetadata', 'customMetadata'])) {
		if (reachedLimit) {
			break;
		}
		if (isReservedWebdavNamespace(object.key, sidecarConfig) || hasFileAncestor(object.key)) {
			continue;
		}
		addImplicitAncestors(object.key);
		if (reachedLimit) {
			break;
		}
		let isCollection = isCollectionObject(object);
		entries.set(object.key, { key: object.key, object, isCollection });
		if (isCollection) {
			reachableCollections.add(object.key);
		} else {
			reachableCollections.delete(object.key);
		}
		if (entries.size >= limit) {
			reachedLimit = true;
		}
	}

	if (!reachedLimit) {
		for await (let sidecarEntry of listDirectorySidecarEntries(bucket, resourcePath, sidecarConfig)) {
			let sidecarPath = sidecarEntry.resourcePath;
			if (
				sidecarPath === resourcePath ||
				!isSameOrDescendantPath(resourcePath, sidecarPath) ||
				isReservedWebdavNamespace(sidecarPath, sidecarConfig)
			) {
				continue;
			}
			let parentPath = getParentPath(sidecarPath);
			if (parentPath !== resourcePath && !reachableCollections.has(parentPath)) {
				continue;
			}

			let sidecarResult =
				sidecarEntry.sidecar !== undefined
					? {
							exists: true,
							sidecar: sidecarEntry.sidecar,
							uploaded: sidecarEntry.sidecar.uploaded ?? sidecarEntry.object.uploaded,
						}
					: await readResourceSidecarState(bucket, sidecarEntry.sidecarKey);
			if (!sidecarResult.exists) {
				continue;
			}
			mergeListedSidecarEntry(entries, sidecarPath, sidecarResult);
			if (entries.get(sidecarPath)?.isCollection) {
				reachableCollections.add(sidecarPath);
			}
			if (entries.size >= limit) {
				reachedLimit = true;
				break;
			}
		}
	}

	let listed = [...entries.values()].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
	for (let index = 0; index < listed.length && index < limit; index++) {
		yield listed[index];
	}
}

export async function resolveResource(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<{ object: R2Object | null; isCollection: boolean } | null> {
	if (resourcePath === '') {
		return { object: null, isCollection: true };
	}

	let resource = await bucket.head(resourcePath);
	if (resource !== null) {
		if (!isCollectionObject(resource)) {
			return { object: resource, isCollection: false };
		}

		let sidecarResult = await readDirectorySidecar(bucket, resourcePath, sidecarConfig);
		if (!sidecarResult.exists) {
			return { object: resource, isCollection: true };
		}

		let directory = sidecarResult.sidecar ?? { kind: 'directory' };
		let customMetadata = mergeDirectoryMetadata(resource.customMetadata, directory);
		let object = customMetadata ? ({ ...resource, customMetadata } as R2Object) : resource;
		return { object, isCollection: true };
	}

	let virtual = await resolveVirtualCollection(bucket, resourcePath, sidecarConfig);
	if (virtual !== null) {
		return { object: virtual, isCollection: true };
	}
	if (await hasNonInternalDescendants(bucket, resourcePath, sidecarConfig)) {
		return { object: null, isCollection: true };
	}
	if (await hasSidecarDescendants(bucket, resourcePath, sidecarConfig)) {
		return { object: null, isCollection: true };
	}

	return null;
}

export async function withFileSidecarMetadata(
	bucket: R2Bucket,
	object: R2Object | null,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<R2Object | null> {
	if (object === null || isCollectionObject(object)) {
		return object;
	}
	let state = await readFileSidecarState(bucket, getDirectorySidecarKey(object.key, sidecarConfig));
	if (!state.exists || state.sidecar === undefined) {
		return object;
	}
	return {
		...object,
		customMetadata: mergeFileMetadata(object.customMetadata, state.sidecar),
	} as R2Object;
}

export async function hasCollectionResourceOrImplicit(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<boolean> {
	let resolved = await resolveResource(bucket, resourcePath, sidecarConfig);
	return resolved?.isCollection ?? false;
}

type DirectoryTransferOptions = {
	deleteSource?: boolean;
	includeDescendants?: boolean;
	mapSidecar?: (sidecar: ResourceSidecar, destinationResourcePath: string) => ResourceSidecar;
};

async function loadDirectorySidecarTransfer(
	bucket: R2Bucket,
	sourceKey: string,
	destinationKey: string,
	mapSidecar: (sidecar: ResourceSidecar, destinationResourcePath: string) => ResourceSidecar,
	destinationResourcePath: string,
	loadedSidecar?: ResourceSidecar,
): Promise<{ destinationKey: string; sourceKey: string; sidecar: ResourceSidecar } | null> {
	let parsed = loadedSidecar;
	if (parsed === undefined) {
		let source = await bucket.get(sourceKey);
		if (source === null) {
			return null;
		}
		let payload = await new Response(source.body).text();
		parsed = parseResourceSidecar(payload);
	}
	if (parsed === undefined) {
		return null;
	}

	return {
		destinationKey,
		sourceKey,
		sidecar: mapSidecar(parsed, destinationResourcePath),
	};
}

type BoundedTaskResult = {
	stopped: boolean;
	failed: boolean;
	error: unknown;
};

async function runBoundedTasks<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number, shouldStop: () => boolean) => Promise<boolean>,
): Promise<BoundedTaskResult> {
	let nextIndex = 0;
	let stopped = false;
	let failed = false;
	let error: unknown;
	let workerCount = Math.min(items.length, Math.max(1, Math.floor(concurrency)));
	let workers = Array.from({ length: workerCount }, async () => {
		while (!stopped) {
			let index = nextIndex++;
			if (index >= items.length) {
				return;
			}
			try {
				let shouldContinue = await worker(items[index], index, () => stopped);
				if (!shouldContinue) {
					stopped = true;
				}
			} catch (caught) {
				stopped = true;
				if (!failed) {
					failed = true;
					error = caught;
				}
			}
		}
	});
	await Promise.all(workers);
	return { stopped, failed, error };
}

export async function transferDirectoryResources(
	bucket: R2Bucket,
	sourcePath: string,
	destination: string,
	mapMetadata: (object: R2Object, targetKey: string) => Record<string, string>,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	options: DirectoryTransferOptions = {},
): Promise<boolean> {
	let includeDescendants = options.includeDescendants ?? true;
	let deleteSource = options.deleteSource ?? false;
	let mapSidecar = options.mapSidecar ?? ((sidecar: ResourceSidecar) => sidecar);

	let sidecarEntries: {
		resourcePath: string;
		sidecarKey: string;
		object: R2Object;
		sidecar: ResourceSidecar | undefined;
	}[] = [];
	for await (let entry of listDirectorySidecarEntries(bucket, sourcePath, sidecarConfig)) {
		sidecarEntries.push(entry);
	}
	if (!includeDescendants) {
		sidecarEntries = sidecarEntries.filter((entry) => entry.resourcePath === sourcePath);
	}

	let sidecarPaths = new Set(sidecarEntries.map((entry) => entry.resourcePath));
	let legacyMarkers: { resourcePath: string; object: R2Object; sidecar: DirectorySidecar }[] = [];
	let fileTransfers: {
		customMetadata: Record<string, string>;
		httpMetadata?: R2HTTPMetadata;
		sourceKey: string;
		targetKey: string;
	}[] = [];
	let deleteKeys: string[] = [];

	if (includeDescendants) {
		for await (let object of listAll(bucket, getCollectionPrefix(sourcePath), true)) {
			if (isCollectionObject(object)) {
				let legacy = readLegacyDirectoryMarker(object.customMetadata);
				if (legacy !== undefined) {
					legacyMarkers.push({
						resourcePath: object.key,
						object,
						sidecar: legacyMarkerToSidecar(legacy),
					});
				}
				if (deleteSource) {
					deleteKeys.push(object.key);
				}
				continue;
			}
			fileTransfers.push({
				customMetadata: mapMetadata(
					sidecarPaths.has(object.key)
						? ({ ...object, customMetadata: stripFileMetadata(object.customMetadata) } as R2Object)
						: object,
					getTransferTargetPath(destination, getCollectionPrefix(sourcePath), object.key),
				),
				httpMetadata: object.httpMetadata,
				sourceKey: object.key,
				targetKey: getTransferTargetPath(destination, getCollectionPrefix(sourcePath), object.key),
			});
			if (deleteSource) {
				deleteKeys.push(object.key);
			}
		}
	}

	let rootObject = await bucket.head(sourcePath);
	if (rootObject !== null && isCollectionObject(rootObject)) {
		let legacy = readLegacyDirectoryMarker(rootObject.customMetadata);
		if (legacy !== undefined) {
			legacyMarkers.push({
				resourcePath: sourcePath,
				object: rootObject,
				sidecar: legacyMarkerToSidecar(legacy),
			});
		}
		if (deleteSource) {
			deleteKeys.push(sourcePath);
		}
	}

	let loadedSidecarTransfers: ({
		destinationKey: string;
		sourceKey: string;
		sidecar: ResourceSidecar;
	} | null)[] = new Array(sidecarEntries.length);
	let sidecarLoadResult = await runBoundedTasks(
		sidecarEntries,
		DIRECTORY_TRANSFER_CONCURRENCY,
		async (entry, index, shouldStop) => {
			let destinationResourcePath = getTransferTargetDirectoryPath(sourcePath, destination, entry.resourcePath);
			let loaded = await loadDirectorySidecarTransfer(
				bucket,
				entry.sidecarKey,
				getDirectorySidecarKey(destinationResourcePath, sidecarConfig),
				mapSidecar,
				destinationResourcePath,
				entry.sidecar,
			);
			if (shouldStop()) {
				return false;
			}
			loadedSidecarTransfers[index] = loaded;
			return loaded !== null;
		},
	);
	if (sidecarLoadResult.failed) {
		throw sidecarLoadResult.error;
	}
	if (sidecarLoadResult.stopped) {
		return false;
	}

	let legacyTransfers = legacyMarkers
		.filter((entry) => !sidecarPaths.has(entry.resourcePath))
		.map((entry) => ({
			sidecar: mapSidecar(entry.sidecar, getTransferTargetDirectoryPath(sourcePath, destination, entry.resourcePath)),
			targetPath: getTransferTargetDirectoryPath(sourcePath, destination, entry.resourcePath),
		}));

	let writtenTargetKeys: string[] = [];
	let writeTasks: ((shouldStop: () => boolean) => Promise<boolean>)[] = [];
	for (const entry of fileTransfers) {
		writeTasks.push(async (shouldStop) => {
			let source = await bucket.get(entry.sourceKey);
			if (source === null) {
				return false;
			}
			if (shouldStop()) {
				return true;
			}
			await bucket.put(entry.targetKey, source.body, {
				httpMetadata: entry.httpMetadata ?? source.httpMetadata,
				customMetadata: entry.customMetadata,
			});
			writtenTargetKeys.push(entry.targetKey);
			return true;
		});
	}
	for (const loadedTransfer of loadedSidecarTransfers) {
		if (loadedTransfer === null) {
			return false;
		}
		writeTasks.push(async () => {
			await putResourceSidecar(bucket, loadedTransfer.destinationKey, loadedTransfer.sidecar);
			writtenTargetKeys.push(loadedTransfer.destinationKey);
			if (deleteSource) {
				deleteKeys.push(loadedTransfer.sourceKey);
			}
			return true;
		});
	}
	for (const transfer of legacyTransfers) {
		writeTasks.push(async () => {
			await writeDirectorySidecar(bucket, transfer.targetPath, transfer.sidecar, sidecarConfig);
			writtenTargetKeys.push(getDirectorySidecarKey(transfer.targetPath, sidecarConfig));
			return true;
		});
	}

	let completed = false;
	try {
		let writeResult = await runBoundedTasks(
			writeTasks,
			DIRECTORY_TRANSFER_CONCURRENCY,
			async (write, _index, shouldStop) => write(shouldStop),
		);
		if (writeResult.failed) {
			throw writeResult.error;
		}
		if (writeResult.stopped) {
			return false;
		}
		completed = true;
	} finally {
		if (!completed && writtenTargetKeys.length > 0) {
			await bucket.delete(writtenTargetKeys).catch(() => {});
		}
	}

	if (deleteSource && deleteKeys.length > 0) {
		await bucket.delete(deleteKeys);
	}

	return true;
}

export async function deleteDirectorySidecars(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<void> {
	let keys: string[] = [];
	for await (let entry of listDirectorySidecarEntries(bucket, resourcePath, sidecarConfig)) {
		keys.push(entry.sidecarKey);
	}
	if (keys.length > 0) {
		await bucket.delete(keys);
	}
}

async function writeStoredObject(
	bucket: R2Bucket,
	sourceKey: string,
	targetKey: string,
	options: {
		customMetadata: Record<string, string>;
		httpMetadata?: R2HTTPMetadata;
		deleteSource?: boolean;
	},
): Promise<R2Object | null> {
	let source = await bucket.get(sourceKey);
	if (source === null) {
		return null;
	}

	let stored = await bucket.put(targetKey, source.body, {
		httpMetadata: options.httpMetadata ?? source.httpMetadata,
		customMetadata: options.customMetadata,
		// 仅在同 key 重写（rewriteStoredObject）时用 etag 乐观锁防止 TOCTOU；
		// 跨 key 传输（transferObject / COPY/MOVE）不加条件，否则 R2 会比较
		// target key 的 etag 与 source etag，几乎永远不匹配，导致操作永久失败。
		...(sourceKey === targetKey ? { onlyIf: { etagMatches: source.etag } } : {}),
	});

	if (stored === null) {
		return null;
	}

	if (options.deleteSource) {
		await bucket.delete(sourceKey);
	}

	return stored;
}

export async function transferObject(
	bucket: R2Bucket,
	object: R2Object,
	target: string,
	customMetadata: Record<string, string>,
	options: { deleteSource?: boolean } = {},
): Promise<R2Object | null> {
	return writeStoredObject(bucket, object.key, target, {
		httpMetadata: object.httpMetadata,
		customMetadata,
		deleteSource: options.deleteSource,
	});
}

export async function rewriteStoredObject(
	bucket: R2Bucket,
	key: string,
	customMetadata: Record<string, string>,
	httpMetadata?: R2HTTPMetadata,
): Promise<R2Object | null> {
	return writeStoredObject(bucket, key, key, {
		httpMetadata,
		customMetadata,
	});
}

function getTransferTargetPath(destination: string, sourcePrefix: string, sourceKey: string): string {
	return joinResourcePath(destination, sourceKey.slice(sourcePrefix.length));
}
