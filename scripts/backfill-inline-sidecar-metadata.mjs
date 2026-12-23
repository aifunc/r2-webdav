#!/usr/bin/env node

import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const DEFAULT_SIDECAR_PREFIX = '.__sidecar__';
export const SIDECAR_INLINE_METADATA_KEY = 'sidecar';
export const SIDECAR_INLINE_METADATA_MAX_BYTES = 4096;
const SIDECAR_SUFFIX = '.json';
const textEncoder = new TextEncoder();
const DEFAULT_OPTIONS = {
	allowLocal: false,
	binding: undefined,
	configPath: 'wrangler.toml',
	dryRun: false,
	environment: undefined,
	prefix: undefined,
};
const OPTION_HANDLERS = {
	'--allow-local': (options) => {
		options.allowLocal = true;
	},
	'--binding': (options, value) => {
		options.binding = value;
	},
	'--config': (options, value) => {
		options.configPath = value;
	},
	'--dry-run': (options) => {
		options.dryRun = true;
	},
	'--env': (options, value) => {
		options.environment = value;
	},
	'--help': () => {
		printUsage(0);
	},
	'--prefix': (options, value) => {
		options.prefix = normalizeResourcePath(value);
	},
};

function printUsage(exitCode) {
	const stream = exitCode === 0 ? process.stdout : process.stderr;
	stream.write(`Usage: node scripts/backfill-inline-sidecar-metadata.mjs [options]

Backfill customMetadata.${SIDECAR_INLINE_METADATA_KEY} on existing R2 sidecars so
directory listings and scans can read sidecar metadata without fetching bodies.

Options:
  --config <path>     Wrangler config file to read. Default: wrangler.toml
  --env <name>        Wrangler environment name.
  --binding <name>    R2 binding name. Defaults to the only configured binding.
  --prefix <path>     Only backfill sidecars for resources under this path.
  --dry-run           Print planned changes without writing.
  --allow-local       Allow running against a local bucket binding.
  --help              Show this message.
`);
	process.exit(exitCode);
}

function parseArgs(argv) {
	const options = { ...DEFAULT_OPTIONS };

	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		const handler = OPTION_HANDLERS[argument];
		if (!handler) {
			process.stderr.write(`Unknown option: ${argument}\n`);
			printUsage(1);
		}

		if (handler.length === 2) {
			const value = argv[index + 1];
			if (!value || value.startsWith('--')) {
				process.stderr.write(`Missing value for ${argument}\n`);
				printUsage(1);
			}
			handler(options, value);
			index += 1;
			continue;
		}

		handler(options);
	}

	return options;
}

function isPlainObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeResourcePath(resourcePath) {
	return String(resourcePath ?? '').replace(/^\/+|\/+$/g, '');
}

export function resolveSidecarPrefix(value) {
	let candidate = normalizeResourcePath(value);
	return candidate && candidate.startsWith('.') ? candidate : DEFAULT_SIDECAR_PREFIX;
}

function parseSidecarPayload(payload) {
	if (typeof payload !== 'string') {
		return undefined;
	}

	try {
		const parsed = JSON.parse(payload);
		if (!isPlainObject(parsed) || (parsed.kind !== 'file' && parsed.kind !== 'directory')) {
			return undefined;
		}
		return parsed;
	} catch {
		return undefined;
	}
}

export function getInlineMetadataBackfill(object, payload) {
	const existingInline = parseSidecarPayload(object.customMetadata?.[SIDECAR_INLINE_METADATA_KEY]);
	if (existingInline !== undefined) {
		return { action: 'already-inline' };
	}

	if (parseSidecarPayload(payload) === undefined) {
		return { action: 'conflict', reason: 'invalid sidecar body' };
	}

	const bytes = textEncoder.encode(payload).byteLength;
	if (bytes > SIDECAR_INLINE_METADATA_MAX_BYTES) {
		return { action: 'oversized', bytes };
	}

	return {
		action: 'update',
		bytes,
		customMetadata: {
			...(object.customMetadata ?? {}),
			[SIDECAR_INLINE_METADATA_KEY]: payload,
		},
	};
}

async function* listAll(bucket, prefix = '') {
	let cursor;

	do {
		const listing = await bucket.list({
			cursor,
			// @ts-ignore R2 list include is supported at runtime.
			include: ['customMetadata'],
			prefix,
		});

		for (const object of listing.objects) {
			yield object;
		}

		cursor = listing.truncated ? listing.cursor : undefined;
	} while (cursor !== undefined);
}

function matchesPrefix(resourcePath, prefix) {
	return prefix === undefined || resourcePath === prefix || resourcePath.startsWith(`${prefix}/`);
}

function escapeLogText(value) {
	return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (character) => {
		let codePoint = character.codePointAt(0).toString(16).padStart(4, '0');
		return `\\u${codePoint}`;
	});
}

export function formatBackfillLogLine(type, sidecarKey, detail) {
	return `[${escapeLogText(type)}] ${escapeLogText(sidecarKey)}${detail ? ` ${escapeLogText(detail)}` : ''}\n`;
}

function logAction(type, sidecarKey, detail) {
	process.stdout.write(formatBackfillLogLine(type, sidecarKey, detail));
}

export async function backfillInlineSidecars(bucket, options = {}) {
	const sidecarPrefix = resolveSidecarPrefix(options.sidecarPrefix);
	const prefix = options.prefix === undefined ? undefined : normalizeResourcePath(options.prefix);
	const dryRun = options.dryRun ?? false;
	const log = options.log ?? logAction;
	const summary = {
		scannedSidecars: 0,
		skippedByPrefix: 0,
		alreadyInline: 0,
		updated: 0,
		skippedOversized: 0,
		skippedMissing: 0,
		conflicts: 0,
	};

	const listingPrefix = `${sidecarPrefix}/${prefix ?? ''}`;
	for await (const listedObject of listAll(bucket, listingPrefix)) {
		const sidecarKey = listedObject.key;
		if (!sidecarKey.startsWith(`${sidecarPrefix}/`) || !sidecarKey.endsWith(SIDECAR_SUFFIX)) {
			continue;
		}

		const resourcePath = sidecarKey.slice(sidecarPrefix.length + 1, -SIDECAR_SUFFIX.length);
		if (!matchesPrefix(resourcePath, prefix)) {
			summary.skippedByPrefix += 1;
			continue;
		}

		summary.scannedSidecars += 1;
		if (parseSidecarPayload(listedObject.customMetadata?.[SIDECAR_INLINE_METADATA_KEY]) !== undefined) {
			summary.alreadyInline += 1;
			continue;
		}

		const sidecarObject = await bucket.get(sidecarKey);
		if (sidecarObject === null) {
			summary.skippedMissing += 1;
			log('skip', sidecarKey, '(object disappeared)');
			continue;
		}

		const payload = await sidecarObject.text();
		const plan = getInlineMetadataBackfill(sidecarObject, payload);
		if (plan.action === 'already-inline') {
			summary.alreadyInline += 1;
			continue;
		}
		if (plan.action === 'oversized') {
			summary.skippedOversized += 1;
			log('skip', sidecarKey, `(body ${plan.bytes} bytes exceeds inline limit)`);
			continue;
		}
		if (plan.action === 'conflict') {
			summary.conflicts += 1;
			log('conflict', sidecarKey, `(${plan.reason})`);
			continue;
		}

		if (!dryRun) {
			const stored = await bucket.put(sidecarKey, payload, {
				httpMetadata: sidecarObject.httpMetadata,
				customMetadata: plan.customMetadata,
				onlyIf: { etagMatches: sidecarObject.etag },
			});
			if (stored === null) {
				summary.conflicts += 1;
				log('conflict', sidecarKey, '(etag changed during backfill)');
				continue;
			}
		}

		summary.updated += 1;
		log(dryRun ? 'plan' : 'update', sidecarKey, `(inline metadata, ${plan.bytes} bytes)`);
	}

	return summary;
}

function getConfiguredSidecarPrefix(config) {
	return resolveSidecarPrefix(config.vars?.SIDECAR_PREFIX);
}

function getSelectedBucket(config, bindingName) {
	if (!Array.isArray(config.r2_buckets) || config.r2_buckets.length === 0) {
		throw new Error('No R2 bucket bindings were found in the selected Wrangler config.');
	}

	if (bindingName) {
		const bucket = config.r2_buckets.find((entry) => entry.binding === bindingName);
		if (!bucket) {
			throw new Error(`R2 binding "${bindingName}" was not found in the selected Wrangler config.`);
		}
		return bucket;
	}

	if (config.r2_buckets.length > 1) {
		throw new Error('Multiple R2 bindings are configured. Re-run with --binding <name>.');
	}

	return config.r2_buckets[0];
}

export async function main(argv = process.argv.slice(2)) {
	try {
		const options = parseArgs(argv);
		process.env.XDG_CONFIG_HOME ??= path.resolve('.tmp/xdg');
		const { getPlatformProxy, unstable_readConfig } = await import('wrangler');

		const config = await unstable_readConfig({
			config: options.configPath,
			env: options.environment,
		});
		const bucketConfig = getSelectedBucket(config, options.binding);
		const sidecarPrefix = getConfiguredSidecarPrefix(config);

		if (bucketConfig.remote !== true && !options.allowLocal) {
			throw new Error(
				`Binding "${bucketConfig.binding}" is not configured with remote = true. Add remote access in wrangler.toml or pass --allow-local for a local-only backfill run.`,
			);
		}

		const platform = await getPlatformProxy({
			configPath: options.configPath,
			environment: options.environment,
		});

		try {
			const bucket = platform.env[bucketConfig.binding];
			if (!bucket || typeof bucket.list !== 'function') {
				throw new Error(`Binding "${bucketConfig.binding}" is not available as an R2 bucket.`);
			}

			const summary = await backfillInlineSidecars(bucket, {
				dryRun: options.dryRun,
				prefix: options.prefix,
				sidecarPrefix,
			});

			process.stdout.write(`\nScanned sidecars: ${summary.scannedSidecars}
Already inline: ${summary.alreadyInline}
Inline metadata updates: ${summary.updated}${options.dryRun ? ' (planned)' : ''}
Skipped (oversized): ${summary.skippedOversized}
Skipped (missing): ${summary.skippedMissing}
Skipped (prefix): ${summary.skippedByPrefix}
Conflicts: ${summary.conflicts}
Mode: ${options.dryRun ? 'dry-run' : 'apply'}
Binding: ${bucketConfig.binding} (${bucketConfig.bucket_name})
Sidecar prefix: ${sidecarPrefix}
\n`);

			if (summary.conflicts > 0) {
				process.exitCode = 1;
			}
		} finally {
			await platform.dispose();
		}
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
