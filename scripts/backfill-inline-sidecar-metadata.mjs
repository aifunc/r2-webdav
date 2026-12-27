#!/usr/bin/env node

import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
	inlineSidecarMetadata,
	isMetadataTooLargeError,
	resolveSidecarPrefix,
	sidecarResourcePath,
	SIDECAR_INLINE_METADATA_KEY,
	SIDECAR_INLINE_METADATA_MAX_BYTES,
} from '../src/shared/sidecar-format.js';
import { listAll, logAction, matchesPrefix, normalizeResourcePath, runMaintenanceCli } from './sidecar-maintenance.mjs';

export { formatLogLine as formatBackfillLogLine } from './sidecar-maintenance.mjs';
export { resolveSidecarPrefix, SIDECAR_INLINE_METADATA_KEY, SIDECAR_INLINE_METADATA_MAX_BYTES };
const textEncoder = new TextEncoder();

const USAGE = `Usage: node scripts/backfill-inline-sidecar-metadata.mjs [options]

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
`;

function isPlainObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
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

	const parsed = parseSidecarPayload(payload);
	if (parsed === undefined) {
		return { action: 'conflict', reason: 'invalid sidecar body' };
	}
	if (parsed.kind === 'directory') {
		if (parsed.uploaded === undefined) {
			if (!(object.uploaded instanceof Date) || !Number.isFinite(object.uploaded.getTime())) {
				return { action: 'conflict', reason: 'missing directory timestamp' };
			}
			// The validated root is a nonempty object. Preserve unknown fields and number literals verbatim.
			payload = payload.replace('{', `{"uploaded":"${object.uploaded.toISOString()}",`);
		} else if (typeof parsed.uploaded !== 'string' || !Number.isFinite(Date.parse(parsed.uploaded))) {
			return { action: 'conflict', reason: 'invalid directory timestamp' };
		}
	}

	const bytes = textEncoder.encode(payload).byteLength;
	const customMetadata = inlineSidecarMetadata(payload, object.customMetadata, bytes);
	if (!customMetadata) return { action: 'oversized', bytes };
	return { action: 'update', body: payload, bytes, customMetadata };
}

export async function backfillInlineSidecars(bucket, options = {}) {
	const sidecarPrefix = resolveSidecarPrefix(options.sidecarPrefix, { strict: true });
	const prefix = normalizeResourcePath(options.prefix);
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

	const listingPrefix = `${sidecarPrefix}/${prefix}`;
	for await (const listedObject of listAll(bucket, listingPrefix)) {
		const sidecarKey = listedObject.key;
		const resourcePath = sidecarResourcePath(sidecarKey, sidecarPrefix);
		if (resourcePath === null) continue;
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
			log(
				'skip',
				sidecarKey,
				plan.bytes > SIDECAR_INLINE_METADATA_MAX_BYTES
					? `(body ${plan.bytes} bytes exceeds inline limit)`
					: '(merged custom metadata exceeds inline budget)',
			);
			continue;
		}
		if (plan.action === 'conflict') {
			summary.conflicts += 1;
			log('conflict', sidecarKey, `(${plan.reason})`);
			continue;
		}

		if (!dryRun) {
			let stored;
			try {
				stored = await bucket.put(sidecarKey, plan.body, {
					httpMetadata: sidecarObject.httpMetadata,
					customMetadata: plan.customMetadata,
					onlyIf: { etagMatches: sidecarObject.etag },
				});
			} catch (error) {
				if (!isMetadataTooLargeError(error)) throw error;
				summary.skippedOversized += 1;
				log('skip', sidecarKey, '(R2 rejected custom metadata size: 10012)');
				continue;
			}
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

export async function main(argv = process.argv.slice(2)) {
	return runMaintenanceCli(argv, {
		usage: USAGE,
		run: backfillInlineSidecars,
		formatSummary: (summary, planned) => `Scanned sidecars: ${summary.scannedSidecars}
Already inline: ${summary.alreadyInline}
Inline metadata updates: ${summary.updated}${planned}
Skipped (oversized): ${summary.skippedOversized}
Skipped (missing): ${summary.skippedMissing}
Skipped (prefix): ${summary.skippedByPrefix}`,
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
