import { DIRECTORY_TRANSFER_CONCURRENCY } from '../shared/constants';
import {
	convertDirectoryMarker,
	matchesDirectoryMetadata,
	readMatchingDirectory,
	readStoredDirectory,
} from '../shared/directory-migration.js';
import { discardUnreadBody, isCanonicalResourcePath, sidecarResourcePath } from '../shared/sidecar-format.js';
import { DEFAULT_SIDECAR_CONFIG, getSidecarPrefix } from '../shared/sidecar';
import {
	getDirectorySidecarKey,
	isDirectorySidecarKey,
	mergeSidecarMetadata,
	parseInlineResourceSidecar,
	parseResourceSidecar,
	putResourceSidecar,
	readDirectorySidecarState,
	readFileSidecarState,
	readResourceSidecarState,
	type ResourceSidecarState,
	serializeResourceSidecar,
	stripLocksAndDeadProperties,
} from './directories';
import { LockMutationGuardLostError } from './locks';
import {
	getCollectionPrefix,
	isCollectionObject,
	isReservedWebdavNamespace,
	isSameOrDescendantPath,
	joinResourcePath,
	getParentPath,
	trimTrailingSlash,
} from './path';
import { readFreshHead } from './request-cache';
import type { DirectorySidecar, LockDetails, ResourceSidecar, SidecarConfig } from '../shared/types';

const LIST_RETRYABLE_ERROR_FRAGMENT = 'Unspecified error (0)';
const MAX_BUCKET_LIST_ATTEMPTS = 2;
export const R2_DELETE_BATCH_SIZE = 1000;
export const PENDING_MOVE_SUFFIX = '/.move-pending';
export const FILE_REMOVED_SUFFIX = '/.file-removed';
const SIDECAR_READ_BATCH_SIZE = 4;

export type ListedResource = {
	key: string;
	object: R2Object | null;
	isCollection: boolean;
};

export class CollectionLimitExceededError extends Error {}
export class DirectoryTransferConflictError extends Error {}

function checkEntryLimit(entries: Map<string, ListedResource>, maxEntries: number): void {
	// 合并只会新增或替换资源，不会移除已有路径；超过上限即为最终结果。
	if (entries.size > maxEntries) {
		throw new CollectionLimitExceededError();
	}
}

type ListedSidecar = {
	resourcePath: string;
	sidecarKey: string;
	sidecar: ResourceSidecar | undefined;
	uploaded: Date;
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

async function* listPages(bucket: R2Bucket, options: R2ListOptions, context: string) {
	for (;;) {
		let page = await listBucket(bucket, options, context);
		if (page.truncated && (!page.cursor || page.cursor === options.cursor)) {
			throw new Error(`R2 list cursor did not advance: ${context}`);
		}
		yield page;
		if (!page.truncated) return;
		options = { ...options, cursor: page.cursor };
	}
}

function getDirectorySidecarRoot(sidecarConfig: SidecarConfig): string {
	return `${getSidecarPrefix(sidecarConfig)}/`;
}

export type DeleteScan = { hasDescendants: boolean; revealedCollection: boolean };

// 删除文件后，同一 URI 可能露出一个目录。先标记，再删文件；丢响应重试时要求显式的目录 URI。
export async function protectFileRemoval(
	bucket: R2Bucket,
	path: string,
	config: SidecarConfig,
	scan: DeleteScan,
	state: ResourceSidecarState,
): Promise<void> {
	let hasDirectory = scan.hasDescendants || (state.exists && state.sidecar?.kind !== 'file');
	if (hasDirectory && !scan.revealedCollection) {
		await bucket.put(getDirectorySidecarRoot(config) + path + FILE_REMOVED_SUFFIX, '');
	}
}

export function pendingMoveKey(path: string, config: SidecarConfig): string {
	return getDirectorySidecarRoot(config) + path + PENDING_MOVE_SUFFIX;
}

function* listedAncestors(key: string, collectionPrefix: string) {
	for (let slash = key.indexOf('/', collectionPrefix.length); slash !== -1; slash = key.indexOf('/', slash + 1)) {
		yield key.slice(0, slash);
	}
}

function hasFileAncestor(entries: Map<string, ListedResource>, key: string, collectionPrefix: string): boolean {
	for (let parent of listedAncestors(key, collectionPrefix)) {
		if (entries.get(parent)?.isCollection === false) return true;
	}
	return false;
}

function addImplicitDirectory(entries: Map<string, ListedResource>, key: string, maxEntries: number): void {
	if (entries.has(key)) return;
	entries.set(key, { key, object: null, isCollection: true });
	checkEntryLimit(entries, maxEntries);
}

function mergeListedSidecarEntry(
	entries: Map<string, ListedResource>,
	resourcePath: string,
	sidecarResult: { exists: boolean; sidecar?: ResourceSidecar; uploaded?: Date },
): void {
	if (!sidecarResult.exists) {
		return;
	}
	let sidecar = sidecarResult.sidecar ?? { kind: 'directory' as const };
	let existing = entries.get(resourcePath);
	if (existing?.object) {
		if (existing.isCollection !== (sidecar.kind === 'directory')) return;
		let customMetadata = mergeSidecarMetadata(existing.object.customMetadata, sidecar);
		entries.set(resourcePath, {
			...existing,
			object: { ...existing.object, customMetadata } as R2Object,
		});
		return;
	}
	if (sidecar.kind === 'file') return;
	let object = createVirtualDirectoryObject(
		resourcePath,
		mergeSidecarMetadata(undefined, sidecar),
		sidecarResult.uploaded,
	);
	entries.set(resourcePath, { key: resourcePath, object, isCollection: true });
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

async function* listDescendantSidecars(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
	{
		recursive = true,
		forTransfer = false,
		listing,
		finishPage,
	}: {
		recursive?: boolean;
		forTransfer?: boolean;
		listing?: ListingState;
		finishPage?: (prefixes: string[]) => Promise<boolean>;
	} = {},
): AsyncGenerator<ListedSidecar> {
	let reserved = getSidecarPrefix(sidecarConfig);
	let prefix = getDirectorySidecarRoot(sidecarConfig) + getCollectionPrefix(resourcePath);
	let options: R2ListOptions = { prefix, delimiter: recursive ? undefined : '/', include: ['customMetadata'] };
	for await (let page of listPages(bucket, options, 'listDescendantSidecars')) {
		for (let object of page.objects) {
			if (forTransfer && sidecarResourcePath(object.key, reserved, PENDING_MOVE_SUFFIX) !== null) {
				throw new DirectoryTransferConflictError('Source contains an unfinished MOVE');
			}
			let sidecarPath = sidecarResourcePath(object.key, reserved);
			// 根自身的 .json 也在枚举前缀内，但不是子项，不参与条数限制或传输。
			if (sidecarPath === '' && resourcePath === '' && listing && listing.projection !== 'links') {
				listing.root = await resolveVirtualCollection(bucket, '', sidecarConfig, object);
				continue;
			}
			if (sidecarPath === null || sidecarPath === resourcePath || !isSameOrDescendantPath(resourcePath, sidecarPath)) {
				continue;
			}
			if (listing) {
				if (!isCanonicalResourcePath(sidecarPath)) continue;
				// 即使孤立的文件 sidecar 不渲染成成员，它也属于隐式目录的存在性证据。
				listing.hasSidecar = true;
				// 已有路径的链接不依赖属性；实体对象的版本、时间和长度都来自 R2 自身。
				if (listing.projection === 'links' && listing.entries.has(sidecarPath)) continue;
				if (listing.projection === 'object' && listing.entries.get(sidecarPath)?.object) continue;
			}
			if (!recursive && !isDirectChildPath(resourcePath, sidecarPath)) {
				continue;
			}
			yield {
				resourcePath: sidecarPath,
				sidecarKey: object.key,
				uploaded: object.uploaded,
				sidecar: parseInlineResourceSidecar(object),
			};
		}
		if (finishPage && !(await finishPage(page.delimitedPrefixes ?? []))) return;
	}
}

async function hasNonInternalDescendants(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
): Promise<boolean> {
	let prefix = getCollectionPrefix(resourcePath);
	let reserved = getSidecarPrefix(sidecarConfig);
	// 仅沿保留前缀的祖先逐层复核。分隔符把整棵内部树折成一项，避免扫描所有 sidecar。
	if (prefix && reserved.startsWith(prefix)) {
		while (prefix) {
			let nested = '';
			// 最多排除保留键本身和同名子前缀，第三项必然可见。R2 仍可能提前分页。
			for await (let page of listPages(bucket, { prefix, delimiter: '/', limit: 3 }, 'hasNonInternalDescendants')) {
				if (page.objects.some((object) => !isReservedWebdavNamespace(object.key, sidecarConfig))) return true;
				for (let child of page.delimitedPrefixes ?? []) {
					if (child === `${reserved}/`) continue;
					if (!reserved.startsWith(child)) return true;
					nested = child;
				}
			}
			prefix = nested;
		}
		return false;
	}
	for await (let page of listPages(bucket, { prefix, limit: 1 }, 'hasNonInternalDescendants')) {
		if (page.objects.some((object) => !isReservedWebdavNamespace(object.key, sidecarConfig))) return true;
	}
	return false;
}

async function hasSidecarDescendants(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
): Promise<boolean> {
	let prefix = getDirectorySidecarRoot(sidecarConfig) + getCollectionPrefix(resourcePath);
	for await (let object of listAll(bucket, prefix, true, [])) {
		if (isDirectorySidecarKey(object.key, sidecarConfig)) {
			return true;
		}
	}
	return false;
}

export async function probeFileRemoval(
	bucket: R2Bucket,
	path: string,
	config: SidecarConfig,
	moveSource?: MoveSourceListing,
): Promise<DeleteScan> {
	let key = getDirectorySidecarRoot(config) + path;
	let hasDescendants = await hasNonInternalDescendants(bucket, path, config);
	// 普通文件的空页同时排除了目录和两个恢复标记。已有后代时不遍历整棵树。
	if (!hasDescendants) {
		let revealedCollection = false;
		for await (let page of listPages(bucket, { prefix: `${key}/`, limit: 4 }, 'probeFileRemoval')) {
			for (let object of page.objects) {
				if (object.key === key + FILE_REMOVED_SUFFIX) revealedCollection = true;
				if (moveSource && object.key === key + PENDING_MOVE_SUFFIX) moveSource.pendingMove = true;
				if (isDirectorySidecarKey(object.key, config)) hasDescendants = true;
			}
			if (!page.truncated) return { hasDescendants, revealedCollection };
			if (hasDescendants) break;
		}
	}
	// 找到同名目录不等于排除了后续页上的标记，改用精确键复核。
	let [removed, pending] = await Promise.all([
		bucket.head(key + FILE_REMOVED_SUFFIX),
		moveSource ? bucket.head(key + PENDING_MOVE_SUFFIX) : null,
	]);
	if (moveSource && pending) moveSource.pendingMove = true;
	return { hasDescendants, revealedCollection: removed !== null };
}

async function readDirectorySidecar(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
): Promise<{ exists: boolean; sidecar: DirectorySidecar | undefined; uploaded: Date | undefined }> {
	return readDirectorySidecarState(bucket, getDirectorySidecarKey(resourcePath, sidecarConfig));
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

export async function resolveVirtualCollection(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
	listed?: R2Object,
): Promise<R2Object | null> {
	let sidecar = listed && parseInlineResourceSidecar(listed);
	if (sidecar?.kind === 'file') return null;
	let state = sidecar
		? { exists: true, sidecar, uploaded: sidecar.uploaded ?? listed?.uploaded }
		: await readDirectorySidecar(bucket, resourcePath, sidecarConfig);
	if (!state.exists) return null;
	let metadata = mergeSidecarMetadata(undefined, state.sidecar ?? { kind: 'directory' });
	return createVirtualDirectoryObject(resourcePath, metadata, state.uploaded);
}

export async function* listAll(
	bucket: R2Bucket,
	prefix: string,
	isRecursive: boolean = false,
	include: R2ListOptions['include'] = ['httpMetadata', 'customMetadata'],
) {
	for await (let page of listPages(bucket, { prefix, delimiter: isRecursive ? undefined : '/', include }, 'listAll')) {
		for (let object of page.objects) {
			yield object;
		}
	}
}

type ListingState = {
	entries: Map<string, ListedResource>;
	root: R2Object | null;
	projection: 'links' | 'object' | 'full';
	hasSidecar?: boolean;
};

export async function readResourceListing(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	{
		recursive = false,
		projection = 'full',
		maxEntries = Infinity,
	}: {
		recursive?: boolean;
		projection?: ListingState['projection'];
		maxEntries?: number;
	} = {},
): Promise<{ object: R2Object | null; isCollection: boolean; entries: Iterable<ListedResource> } | null> {
	let stored = await resolveResource(bucket, resourcePath, sidecarConfig, { hasDescendants: false });
	if (stored && !stored.isCollection) return { ...stored, entries: [] };
	let listing: ListingState = { entries: new Map(), root: stored?.object ?? null, projection };
	let collect = recursive ? collectDescendants : collectChildren;
	await collect(bucket, resourcePath, sidecarConfig, listing, maxEntries);
	await collectSidecars(bucket, resourcePath, sidecarConfig, listing, maxEntries, recursive);
	if (!stored && !listing.entries.size && !listing.hasSidecar) return null;
	let entries = listing.entries.values();
	return {
		object: listing.root,
		isCollection: true,
		entries: recursive ? [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) : entries,
	};
}

async function collectChildren(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
	listing: ListingState,
	maxEntries: number,
): Promise<void> {
	let { entries, projection } = listing;
	let prefix = getCollectionPrefix(resourcePath);
	let reserved = getSidecarPrefix(sidecarConfig);
	let options: R2ListOptions = {
		prefix,
		delimiter: '/',
		include: projection === 'links' ? ['customMetadata'] : ['httpMetadata', 'customMetadata'],
	};
	for await (let page of listPages(bucket, options, 'listCollectionChildren')) {
		for (let object of page.objects) {
			if (isReservedWebdavNamespace(object.key, sidecarConfig) || entries.get(object.key)?.object) continue;
			entries.set(object.key, { key: object.key, object, isCollection: isCollectionObject(object) });
			checkEntryLimit(entries, maxEntries);
		}

		for (let childPrefix of page.delimitedPrefixes ?? []) {
			let childPath = trimTrailingSlash(childPrefix);
			if (childPath === '' || entries.has(childPath) || isReservedWebdavNamespace(childPath, sidecarConfig)) {
				continue;
			}
			// 显式目录元数据由 collectSidecars 合并；此处只认真实对象形成的隐式子目录。
			if (reserved.startsWith(childPrefix) && !(await hasNonInternalDescendants(bucket, childPath, sidecarConfig)))
				continue;
			addImplicitDirectory(entries, childPath, maxEntries);
		}
	}
}

async function collectSidecars(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
	listing: ListingState,
	maxEntries: number,
	recursive: boolean,
): Promise<void> {
	let { entries } = listing;
	let prefix = getCollectionPrefix(resourcePath);
	function merge(key: string, state: Awaited<ReturnType<typeof listedSidecarState>>): void {
		if (state.sidecar?.kind === 'directory') {
			for (let parent of listedAncestors(key, prefix)) {
				addImplicitDirectory(entries, parent, maxEntries);
				// 浅层只展示第一段，不能把子目录的属性或创建时间带到隐式祖先。
				if (!recursive) return;
			}
		} else if (!isDirectChildPath(resourcePath, key) && (!recursive || !entries.has(getParentPath(key)))) {
			return;
		}
		mergeListedSidecarEntry(entries, key, state);
		checkEntryLimit(entries, maxEntries);
	}

	// 内联项直接合并；遇到旧格式时按原顺序批量读取，避免一次拉取整个目录。
	let pending: ListedSidecar[] = [];
	let possibleAdditions = 0;
	async function flushSidecars(): Promise<void> {
		// 等待本批全部结束；失败时不启动下一批，也不留下悬空的读取。
		let states = await Promise.allSettled(pending.map((entry) => listedSidecarState(bucket, entry)));
		for (let [index, state] of states.entries()) {
			if (state.status === 'rejected') throw state.reason;
			merge(pending[index].resourcePath, state.value);
		}
		pending.length = 0;
		possibleAdditions = 0;
	}
	async function* candidates() {
		let probePath: string | undefined;
		let root = getDirectorySidecarRoot(sidecarConfig);
		yield* listDescendantSidecars(bucket, resourcePath, sidecarConfig, {
			recursive,
			listing,
			async finishPage(prefixes) {
				if (pending.length) await flushSidecars();
				for (let childPrefix of prefixes) {
					let child = trimTrailingSlash(childPrefix.slice(root.length));
					if (entries.has(child) || isReservedWebdavNamespace(child, sidecarConfig)) continue;
					// 单个未知前缀只查该子树；多个合并为一次分页扫描，不逐目录发 LIST。
					probePath ??= child;
					if (probePath !== child) probePath = resourcePath;
				}
				return true;
			},
		});
		if (probePath === undefined || entries.has(probePath)) return;
		let probe = probePath;
		for await (let entry of listDescendantSidecars(bucket, probe, sidecarConfig, {
			async finishPage() {
				if (pending.length) await flushSidecars();
				return !entries.has(probe);
			},
		})) {
			let slash = entry.resourcePath.indexOf('/', prefix.length);
			if (slash < 0 || !isCanonicalResourcePath(entry.resourcePath)) continue;
			listing.hasSidecar = true;
			if (!entries.has(entry.resourcePath.slice(0, slash))) yield entry;
			if (entries.has(probePath)) return;
		}
	}
	for await (let entry of candidates()) {
		if (recursive && hasFileAncestor(entries, entry.resourcePath, prefix)) continue;
		if (entry.sidecar !== undefined && pending.length === 0) {
			merge(entry.resourcePath, {
				exists: true,
				sidecar: entry.sidecar,
				uploaded: entry.sidecar.uploaded ?? entry.uploaded,
			});
			continue;
		}
		pending.push(entry);
		// 已有路径只会更新元数据。目录刚好满额时也不能将这些读取退化成逐个串行请求。
		if (!entries.has(entry.resourcePath)) {
			possibleAdditions++;
			if (recursive) {
				for (let parent of listedAncestors(entry.resourcePath, prefix)) {
					if (!entries.has(parent)) possibleAdditions++;
				}
			}
		}
		if (pending.length >= SIDECAR_READ_BATCH_SIZE || entries.size + possibleAdditions > maxEntries) {
			await flushSidecars();
		}
	}
}

function listedSidecarState(bucket: R2Bucket, entry: ListedSidecar) {
	return entry.sidecar === undefined
		? readResourceSidecarState(bucket, entry.sidecarKey)
		: { exists: true, sidecar: entry.sidecar, uploaded: entry.sidecar.uploaded ?? entry.uploaded };
}

async function collectDescendants(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig,
	listing: ListingState,
	maxEntries: number,
): Promise<void> {
	let { entries } = listing;
	let collectionPrefix = getCollectionPrefix(resourcePath);

	for await (let object of listAll(bucket, collectionPrefix, true, ['httpMetadata', 'customMetadata'])) {
		if (
			isReservedWebdavNamespace(object.key, sidecarConfig) ||
			hasFileAncestor(entries, object.key, collectionPrefix)
		) {
			continue;
		}
		for (let parent of listedAncestors(object.key, collectionPrefix)) addImplicitDirectory(entries, parent, maxEntries);
		let isCollection = isCollectionObject(object);
		entries.set(object.key, { key: object.key, object, isCollection });
		checkEntryLimit(entries, maxEntries);
	}
}

export async function resolveResource(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
	{ hasDescendants }: { hasDescendants?: boolean } = {},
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

		let customMetadata = mergeSidecarMetadata(resource.customMetadata, sidecarResult.sidecar ?? { kind: 'directory' });
		return { object: { ...resource, customMetadata } as R2Object, isCollection: true };
	}

	let virtual = await resolveVirtualCollection(bucket, resourcePath, sidecarConfig);
	if (virtual !== null) {
		return { object: virtual, isCollection: true };
	}
	// 只读枚举推迟判断；写操作可复用同一守卫内已完成的检查，包括已确认的空清单。
	hasDescendants ??=
		(await hasNonInternalDescendants(bucket, resourcePath, sidecarConfig)) ||
		(await hasSidecarDescendants(bucket, resourcePath, sidecarConfig));
	return hasDescendants ? { object: null, isCollection: true } : null;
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
		customMetadata: mergeSidecarMetadata(object.customMetadata, state.sidecar),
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

// 仅供同一个 MOVE 在写守卫内复用；不要跨请求保留源清单。
export type MoveSourceListing = {
	objects: R2Object[];
	sidecars: Omit<ListedSidecar, 'uploaded'>[];
	lockScope?: LockDetails['scope'];
	replayKeys?: string[];
	pendingMove?: boolean;
};

export type DirectoryTransferOptions = {
	deleteSource?: boolean;
	includeDescendants?: boolean;
	mapSidecar?: (sidecar: ResourceSidecar, destinationResourcePath: string) => ResourceSidecar;
	overwriteKeys?: Set<string>;
	moveSource?: MoveSourceListing;
};

type LegacyMarkerTransfer = {
	marker: R2Object;
	sidecar: DirectorySidecar;
	sourceVersion?: string;
	written?: { key: string; version: string; sidecar: ResourceSidecar };
};

async function verifyMarkerMove(
	bucket: R2Bucket,
	entry: LegacyMarkerTransfer,
	sidecarConfig: SidecarConfig,
): Promise<void> {
	let { marker, written, sourceVersion } = entry;
	if (!written?.version) throw new DirectoryTransferConflictError('Missing MOVE target version');
	let expected = { version: written.version, body: serializeResourceSidecar(written.sidecar) };
	if (!(await readStoredDirectory(await bucket.get(written.key), expected))) {
		throw new DirectoryTransferConflictError('Directory sidecar failed MOVE read-back');
	}
	// 相同的空正文 ETag 无法识别替换。R2 不支持条件 DELETE，版本复核不能代替写守卫。
	let source = await readFreshHead(bucket, getDirectorySidecarKey(marker.key, sidecarConfig));
	if (
		(sourceVersion ? source?.version !== sourceVersion : source !== null) ||
		(await readFreshHead(bucket, written.key))?.version !== written.version ||
		(await readFreshHead(bucket, marker.key))?.version !== marker.version
	)
		throw new DirectoryTransferConflictError('Directory marker or sidecar changed during MOVE');
}

type BoundedTaskResult = {
	stopped: boolean;
	failed: boolean;
	error: unknown;
};

export async function runBoundedTasks<T>(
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

export async function deleteInBatches(bucket: R2Bucket, keys: string[]): Promise<void> {
	for (let start = 0; start < keys.length; start += R2_DELETE_BATCH_SIZE) {
		// 逐批经过写保护；失败立即停止，不在小批次额外复制数组。
		await bucket.delete(keys.length <= R2_DELETE_BATCH_SIZE ? keys : keys.slice(start, start + R2_DELETE_BATCH_SIZE));
	}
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

	let moveSource = options.moveSource;
	let prefix = getCollectionPrefix(sourcePath);
	function targetPath(key: string): string {
		if (!isCanonicalResourcePath(key)) throw new DirectoryTransferConflictError('Ambiguous source path');
		let target = key === sourcePath ? destination : joinResourcePath(destination, key.slice(prefix.length));
		if (isReservedWebdavNamespace(target, sidecarConfig)) {
			throw new DirectoryTransferConflictError('Reserved destination path');
		}
		return target;
	}

	let pendingKey = pendingMoveKey(sourcePath, sidecarConfig);
	// 浅复制不枚举后代；只在即将覆盖已有目标时单独核对本目录的屏障。
	if (moveSource?.pendingMove || (!includeDescendants && options.overwriteKeys && (await bucket.head(pendingKey)))) {
		throw new DirectoryTransferConflictError('Source contains an unfinished MOVE');
	}
	let sidecarEntries: MoveSourceListing['sidecars'] = [];
	let sourceKey = getDirectorySidecarKey(sourcePath, sidecarConfig);
	let sourceState = await readResourceSidecarState(bucket, sourceKey, { metadataFirst: true });
	if (sourceState.exists) {
		if (!sourceState.sidecar) throw new DirectoryTransferConflictError('Invalid source sidecar');
		sidecarEntries.push({ resourcePath: sourcePath, sidecarKey: sourceKey, sidecar: sourceState.sidecar });
	}
	if (moveSource) {
		for (let entry of moveSource.sidecars) {
			if (!entry.sidecar) throw new DirectoryTransferConflictError('Invalid source sidecar');
			sidecarEntries.push(entry);
		}
	} else if (includeDescendants) {
		for await (let entry of listDescendantSidecars(bucket, sourcePath, sidecarConfig, { forTransfer: true })) {
			sidecarEntries.push(entry);
		}
	}

	// 必须先解析旧版正文再判断类型。目录 sidecar 不拥有同名文件的旧属性，反之亦然。
	let sidecars = new Map<string, ResourceSidecar>();
	let sidecarLoadResult = await runBoundedTasks(sidecarEntries, DIRECTORY_TRANSFER_CONCURRENCY, async (entry) => {
		let parsed = entry.sidecar;
		if (!parsed) {
			let source = await bucket.get(entry.sidecarKey);
			if (!source) return false;
			parsed = parseResourceSidecar(await new Response(source.body).text());
			if (!parsed) throw new DirectoryTransferConflictError('Invalid source sidecar');
		}
		sidecars.set(entry.resourcePath, parsed);
		return true;
	});
	if (sidecarLoadResult.failed) throw sidecarLoadResult.error;
	if (sidecarLoadResult.stopped) return false;
	let legacyMarkers: LegacyMarkerTransfer[] = [];
	function planLegacyMarker(object: R2Object): void {
		let sidecar = convertDirectoryMarker(object);
		if (!sidecar) throw new DirectoryTransferConflictError('Unrepresentable directory marker');
		legacyMarkers.push({ marker: object, sidecar });
	}
	let rootObject = await bucket.head(sourcePath);
	if (rootObject && isCollectionObject(rootObject)) planLegacyMarker(rootObject);
	let fileTransfers: {
		customMetadata: Record<string, string>;
		httpMetadata?: R2HTTPMetadata;
		sourceKey: string;
		targetKey: string;
	}[] = [];
	let deleteKeys: string[] = [];

	if (includeDescendants) {
		for await (let object of moveSource?.objects ?? listAll(bucket, prefix, true)) {
			if (isReservedWebdavNamespace(object.key, sidecarConfig)) continue;
			let targetKey = targetPath(object.key);
			if (isCollectionObject(object)) {
				planLegacyMarker(object);
				if (deleteSource) {
					deleteKeys.push(object.key);
				}
				continue;
			}
			fileTransfers.push({
				customMetadata: mapMetadata(
					sidecars.get(object.key)?.kind === 'file'
						? ({ ...object, customMetadata: stripLocksAndDeadProperties(object.customMetadata) } as R2Object)
						: object,
					targetKey,
				),
				httpMetadata: object.httpMetadata,
				sourceKey: object.key,
				targetKey,
			});
			if (deleteSource) {
				deleteKeys.push(object.key);
			}
		}
	}

	// 写计划已持有必要字段，不在上传期间同时保留整份 R2 列举结果。
	if (moveSource) {
		moveSource.objects.length = 0;
		moveSource.sidecars.length = 0;
	}

	// 已有 sidecar 的普通读取会忽略非法字段、优先使用内联值。淘汰旧标记必须再核对原始正文。
	let preflight = await runBoundedTasks(legacyMarkers, DIRECTORY_TRANSFER_CONCURRENCY, async (entry) => {
		let { marker } = entry;
		if (deleteSource && (!marker.version || (await readFreshHead(bucket, marker.key))?.version !== marker.version)) {
			throw new DirectoryTransferConflictError('Directory marker changed before MOVE');
		}
		let scanned = sidecars.get(marker.key);
		if (scanned) {
			let stored = await bucket.get(getDirectorySidecarKey(marker.key, sidecarConfig));
			let verified = stored && (await readMatchingDirectory(stored, marker));
			// 即使空标记以 sidecar 为准，也不能在锁检查后换成另一份状态。
			if (
				!verified ||
				(deleteSource && !stored?.version) ||
				scanned.kind !== 'directory' ||
				(scanned.uploaded && scanned.uploaded.getTime() !== verified.uploaded.getTime()) ||
				!matchesDirectoryMetadata(verified, scanned)
			) {
				throw new DirectoryTransferConflictError('Directory sidecar conflicts with a legacy marker');
			}
			entry.sidecar = verified;
			entry.sourceVersion = stored?.version;
			sidecars.delete(marker.key);
		}
		return true;
	});
	if (preflight.failed) throw preflight.error;

	// 复用目标锁检查收集的旧键。覆盖过的键既不能被回滚删除，也不再是待清理的旧键。
	let writtenTargetKeys: string[] = [];
	function recordWrite(key: string): void {
		if (!options.overwriteKeys?.delete(key)) writtenTargetKeys.push(key);
	}
	let writeTasks: ((shouldStop: () => boolean) => Promise<boolean>)[] = [];
	for (const entry of fileTransfers) {
		writeTasks.push(async (shouldStop) => {
			let source = await bucket.get(entry.sourceKey);
			if (source === null) {
				return false;
			}
			if (shouldStop()) {
				discardUnreadBody(source);
				return true;
			}
			await bucket.put(entry.targetKey, source.body, {
				httpMetadata: source.httpMetadata ?? entry.httpMetadata,
				customMetadata: entry.customMetadata,
			});
			recordWrite(entry.targetKey);
			return true;
		});
	}
	function planSidecar(resourcePath: string, source: ResourceSidecar, legacy?: LegacyMarkerTransfer): void {
		let target = targetPath(resourcePath);
		let key = getDirectorySidecarKey(target, sidecarConfig);
		let sidecar = mapSidecar(source, target);
		writeTasks.push(async () => {
			let result = await putResourceSidecar(bucket, key, sidecar);
			if (legacy && deleteSource && result) legacy.written = { key, version: result.version, sidecar };
			recordWrite(key);
			return true;
		});
	}
	for (const [path, sidecar] of sidecars) planSidecar(path, sidecar);
	for (const entry of legacyMarkers) planSidecar(entry.marker.key, entry.sidecar, entry);

	if (!writeTasks.length) return false;
	let writeResult = await runBoundedTasks(
		writeTasks,
		DIRECTORY_TRANSFER_CONCURRENCY,
		async (write, _index, shouldStop) => write(shouldStop),
	);
	if (writeResult.stopped) {
		try {
			await deleteInBatches(bucket, writtenTargetKeys);
		} catch (error) {
			console.error('Directory transfer rollback incomplete', { targetCount: writtenTargetKeys.length });
			if (error instanceof LockMutationGuardLostError || !writeResult.failed) throw error;
			throw new AggregateError([writeResult.error, error], 'Directory transfer and rollback failed');
		}
		if (writeResult.failed) throw writeResult.error;
		return false;
	}

	if (deleteSource && legacyMarkers.length) {
		// 版本冲突时保留双方。回滚新键可能误删并发写入的其他版本。
		let checked = await runBoundedTasks(legacyMarkers, DIRECTORY_TRANSFER_CONCURRENCY, async (entry) => {
			await verifyMarkerMove(bucket, entry, sidecarConfig);
			return true;
		});
		if (checked.failed) throw checked.error;
	}
	if (options.overwriteKeys?.size) await deleteInBatches(bucket, [...options.overwriteKeys]);
	if (deleteSource) {
		// 全部目标写入成功后才开始删源；根目录元数据留到最后，失败时不回滚已完成的目标。
		for (let entry of sidecarEntries) {
			if (entry.resourcePath !== sourcePath) deleteKeys.push(entry.sidecarKey);
		}
		if (isCollectionObject(rootObject)) deleteKeys.push(sourcePath);
		if (sourceState.exists) deleteKeys.push(sourceKey);
		for (let key of moveSource?.replayKeys ?? []) deleteKeys.push(key);
		// 跨批删源前持久化屏障。重试沿用源 sidecar 列举，不需要额外 GET；
		// 不能与最后一批合删，也不能在 finally 中清除，否则无法区分部分成功和完整源。
		if (deleteKeys.length > R2_DELETE_BATCH_SIZE) {
			let pending = await bucket.put(pendingKey, JSON.stringify({ destination, count: deleteKeys.length }), {
				onlyIf: { etagDoesNotMatch: '*' },
			});
			if (pending === null) throw new DirectoryTransferConflictError('MOVE cleanup already pending');
		}
		await deleteInBatches(bucket, deleteKeys);
		if (deleteKeys.length > R2_DELETE_BATCH_SIZE) await bucket.delete([pendingKey]);
	}

	return true;
}

export async function deleteDirectorySidecars(
	bucket: R2Bucket,
	resourcePath: string,
	sidecarConfig: SidecarConfig = DEFAULT_SIDECAR_CONFIG,
): Promise<void> {
	let keys: string[] = [];
	let reserved = getSidecarPrefix(sidecarConfig);
	let prefix = getDirectorySidecarRoot(sidecarConfig) + getCollectionPrefix(resourcePath);
	let ownKey = getDirectorySidecarKey(resourcePath, sidecarConfig);
	for await (let object of listAll(bucket, prefix, true, [])) {
		if (object.key === ownKey) continue;
		if (
			isDirectorySidecarKey(object.key, sidecarConfig) ||
			sidecarResourcePath(object.key, reserved, FILE_REMOVED_SUFFIX) !== null
		) {
			keys.push(object.key);
		}
	}
	if ((await readResourceSidecarState(bucket, ownKey)).exists) {
		keys.push(ownKey);
	}
	await deleteInBatches(bucket, keys);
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
