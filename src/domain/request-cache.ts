type RequestReadCache = {
	heads: Map<string, Promise<unknown>>;
	sidecars: Map<string, Promise<unknown>>;
};

const requestReadCaches = new WeakMap<R2Bucket, RequestReadCache>();

function getOrLoad<T>(cache: Map<string, Promise<unknown>>, key: string, load: () => Promise<T>): Promise<T> {
	let cached = cache.get(key);
	if (cached !== undefined) {
		return cached as Promise<T>;
	}

	let pending: Promise<T>;
	pending = load().catch((error: unknown) => {
		if (cache.get(key) === pending) {
			cache.delete(key);
		}
		throw error;
	});
	cache.set(key, pending);
	return pending;
}

function invalidate(cache: RequestReadCache, key: string): void {
	cache.heads.delete(key);
	cache.sidecars.delete(key);
}

// 破坏性清理前复核版本时，不能命中本次请求较早的 HEAD。
export function readFreshHead(bucket: R2Bucket, key: string): Promise<R2Object | null> {
	let cache = requestReadCaches.get(bucket);
	if (cache) invalidate(cache, key);
	return bucket.head(key);
}

export function createRequestReadCacheBucket(bucket: R2Bucket): R2Bucket {
	let cache: RequestReadCache = { heads: new Map(), sidecars: new Map() };
	let proxy = new Proxy(bucket, {
		get(target, property, receiver) {
			if (property === 'head') {
				return (key: string): Promise<R2Object | null> => getOrLoad(cache.heads, key, () => target.head(key));
			}
			if (property === 'put') {
				return async (
					key: string,
					value: Parameters<R2Bucket['put']>[1],
					options?: Parameters<R2Bucket['put']>[2],
				): Promise<R2Object | null> => {
					try {
						return await target.put(key, value, options);
					} finally {
						invalidate(cache, key);
					}
				};
			}
			if (property === 'delete') {
				return async (keys: string | string[]): Promise<void> => {
					let keyList = Array.isArray(keys) ? keys : [keys];
					for (let key of keyList) {
						invalidate(cache, key);
					}
					try {
						await target.delete(keys);
					} finally {
						for (let key of keyList) {
							invalidate(cache, key);
						}
					}
				};
			}

			let value = Reflect.get(target, property, receiver);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
	requestReadCaches.set(proxy, cache);
	return proxy;
}

export function readSidecarThroughRequestCache<T>(
	bucket: R2Bucket,
	sidecarKey: string,
	load: () => Promise<T>,
): Promise<T> {
	let cache = requestReadCaches.get(bucket);
	if (cache === undefined) {
		return load();
	}
	return getOrLoad(cache.sidecars, sidecarKey, load);
}
