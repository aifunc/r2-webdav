#!/usr/bin/env node

import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { convertDirectoryMarker, getLockSignature, readMatchingDirectory } from '../src/shared/directory-migration.js';
import { isReservedWebdavPath, putSidecarBody, resolveSidecarPrefix } from '../src/shared/sidecar-format.js';
import { listAll, logAction, matchesPrefix, normalizeResourcePath, runMaintenanceCli } from './sidecar-maintenance.mjs';

export {
	matchesLegacyDirectoryMarker,
	parseDirectorySidecar,
	readLegacyDirectoryMarker,
} from '../src/shared/directory-migration.js';

const USAGE = `Usage: node scripts/migrate-directory-sidecars.mjs [options]

Options:
  --config <path>     Wrangler config file to read. Default: wrangler.toml
  --env <name>        Wrangler environment name.
  --binding <name>    R2 binding name. Defaults to the only configured binding.
  --prefix <path>     Only migrate a specific directory prefix.
  --dry-run           Print planned changes without writing or deleting.
  --confirm-writes-paused  Required to apply. Stop all writers first; this flag does not acquire a lock.
  --allow-local       Allow running against a local bucket binding.
  --help              Show this message.
`;

function canonicalizeSidecar(sidecar) {
	return {
		kind: 'directory',
		...(sidecar.props === undefined
			? {}
			: {
					props: Object.fromEntries(
						Object.keys(sidecar.props)
							.sort()
							.map((key) => [key, sidecar.props[key]]),
					),
				}),
		...(sidecar.locks === undefined
			? {}
			: {
					locks: [...sidecar.locks]
						.sort((left, right) =>
							`${getLockSignature(left)}:${left.expiresAt}`.localeCompare(
								`${getLockSignature(right)}:${right.expiresAt}`,
							),
						)
						.map((lockDetails) => ({
							depth: lockDetails.depth,
							expiresAt: lockDetails.expiresAt,
							owner: lockDetails.owner,
							root: lockDetails.root,
							scope: lockDetails.scope,
							timeout: lockDetails.timeout,
							token: lockDetails.token,
						})),
				}),
		...(sidecar.uploaded !== undefined
			? { uploaded: sidecar.uploaded instanceof Date ? sidecar.uploaded.toISOString() : sidecar.uploaded }
			: {}),
	};
}

export function serializeDirectorySidecar(sidecar) {
	return JSON.stringify(canonicalizeSidecar(sidecar));
}

export function matchesSidecar(left, right) {
	return serializeDirectorySidecar(left) === serializeDirectorySidecar(right);
}

function requirePausedWrites(options) {
	if (!options.dryRun && options.writesPaused !== true) {
		throw new Error('Pause all writes to the migration scope, then pass --confirm-writes-paused or use --dry-run.');
	}
}

async function isCurrentVersion(bucket, object) {
	// Empty marker bodies can share an ETag even after replacement by a file.
	return !!object.version && (await bucket.head(object.key))?.version === object.version;
}

export async function migrateDirectorySidecars(bucket, options = {}) {
	requirePausedWrites(options);
	const sidecarPrefix = resolveSidecarPrefix(options.sidecarPrefix, { strict: true });
	const prefix = normalizeResourcePath(options.prefix);
	const log = options.log ?? logAction;
	const summary = {
		conflicts: 0,
		deletedLegacyMarkers: 0,
		legacyMarkers: 0,
		scannedObjects: 0,
		skippedByPrefix: 0,
		validatedSidecars: 0,
		writtenSidecars: 0,
	};

	for await (const object of listAll(bucket, prefix, ['customMetadata', 'httpMetadata'])) {
		summary.scannedObjects += 1;
		if (isReservedWebdavPath(object.key, sidecarPrefix)) continue;
		if (!matchesPrefix(object.key, prefix)) {
			summary.skippedByPrefix += 1;
			continue;
		}

		const marker = object.customMetadata === undefined ? await bucket.head(object.key) : object;
		if (marker?.customMetadata?.resourcetype !== '<collection />') continue;

		summary.legacyMarkers += 1;
		const legacy = convertDirectoryMarker(marker);
		if (!legacy || !marker.version) {
			log(
				'conflict',
				object.key,
				'(unrepresentable marker body, path, timestamp, metadata or missing version; preserve the original)',
			);
			summary.conflicts += 1;
			continue;
		}
		const sidecarKey = `${sidecarPrefix}/${object.key}.json`;
		let target = await bucket.get(sidecarKey);
		const create = target === null;
		if (create) {
			const body = serializeDirectorySidecar(legacy);
			if (!options.dryRun) {
				if (!(await isCurrentVersion(bucket, marker))) {
					log('conflict', object.key, '(marker changed before sidecar creation)');
					summary.conflicts += 1;
					continue;
				}
				const written = await putSidecarBody(bucket, sidecarKey, body, {
					onlyIf: { etagDoesNotMatch: '*' },
				});
				if (written === null) {
					log('conflict', object.key, '(sidecar created during migration)');
					summary.conflicts += 1;
					continue;
				}
				summary.writtenSidecars += 1;
				// Re-read instead of HEAD: the version alone cannot validate the stored representations.
				target = await bucket.get(sidecarKey);
				if (!(await readMatchingDirectory(target, marker, { version: written.version, body }))) {
					log('conflict', object.key, '(sidecar failed read-back verification; inspect both keys)');
					summary.conflicts += 1;
					continue;
				}
			} else {
				summary.writtenSidecars += 1;
			}
		} else {
			if (!(await readMatchingDirectory(target, marker, { version: target.version }))) {
				log('conflict', object.key, '(existing sidecar is malformed or differs in metadata or effective timestamp)');
				summary.conflicts += 1;
				continue;
			}
			summary.validatedSidecars += 1;
		}

		if (!options.dryRun) {
			// R2 has no conditional DELETE. These checks supplement, not replace, a write freeze.
			if (!(await isCurrentVersion(bucket, target)) || !(await isCurrentVersion(bucket, marker))) {
				log('conflict', object.key, '(sidecar or marker changed before cleanup; inspect both keys)');
				summary.conflicts += 1;
				continue;
			}
			await bucket.delete(object.key);
		}
		summary.deletedLegacyMarkers += 1;
		log(options.dryRun ? 'plan' : create ? 'write' : 'cleanup', object.key, `-> ${sidecarKey}`);
	}
	return summary;
}

export async function main(argv = process.argv.slice(2)) {
	return runMaintenanceCli(argv, {
		usage: USAGE,
		requirePausedWrites,
		run: migrateDirectorySidecars,
		formatSummary: (summary, planned) => `Scanned objects: ${summary.scannedObjects}
Legacy markers: ${summary.legacyMarkers}
Sidecars written: ${summary.writtenSidecars}${planned}
Legacy markers deleted: ${summary.deletedLegacyMarkers}${planned}
Existing sidecars validated: ${summary.validatedSidecars}`,
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
