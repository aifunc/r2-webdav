import path from 'node:path';
import process from 'node:process';
import { resolveSidecarPrefix } from '../src/shared/sidecar-format.js';

const OPTIONS = new Map([
	['--allow-local', { key: 'allowLocal' }],
	['--binding', { key: 'binding', takesValue: true }],
	['--config', { key: 'configPath', takesValue: true }],
	['--confirm-writes-paused', { key: 'writesPaused', migrationOnly: true }],
	['--dry-run', { key: 'dryRun' }],
	['--env', { key: 'environment', takesValue: true }],
	['--prefix', { key: 'prefix', takesValue: true }],
]);

function printUsage(usage, error) {
	if (error) process.stderr.write(`${error}\n${usage}`);
	else process.stdout.write(usage);
	process.exit(error ? 1 : 0);
}

function parseArgs(argv, usage, migration) {
	const options = { allowLocal: false, configPath: 'wrangler.toml', dryRun: false };
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === '--help') printUsage(usage);
		const option = OPTIONS.get(argument);
		if (!option || (option.migrationOnly && !migration)) printUsage(usage, `Unknown option: ${argument}`);
		if (!option.takesValue) {
			options[option.key] = true;
			continue;
		}
		const value = argv[++index];
		if (!value || value.startsWith('--')) printUsage(usage, `Missing value for ${argument}`);
		options[option.key] = value;
	}
	return options;
}

export function getSelectedBucket(config, bindingName) {
	const buckets = config.r2_buckets;
	if (!Array.isArray(buckets) || !buckets.length) {
		throw new Error('No R2 bucket bindings were found in the selected Wrangler config.');
	}
	if (!bindingName && buckets.length > 1) {
		throw new Error('Multiple R2 bindings are configured. Re-run with --binding <name>.');
	}
	const selected = bindingName ? buckets.filter((entry) => entry.binding === bindingName) : buckets;
	if (selected.length !== 1) {
		throw new Error(`Expected exactly one R2 binding named "${bindingName}" in the selected Wrangler config.`);
	}
	const [bucket] = selected;
	if (!bucket.binding || !bucket.bucket_name?.trim()) {
		throw new Error('Maintenance requires an explicit R2 binding and bucket_name.');
	}
	// getPlatformProxy can resolve the preview bucket instead of the one in the operator's plan.
	if (bucket.preview_bucket_name !== undefined && bucket.preview_bucket_name !== bucket.bucket_name) {
		throw new Error(
			`Binding "${bucket.binding}": preview_bucket_name differs from bucket_name. Use an unambiguous config.`,
		);
	}
	return bucket;
}

export async function runMaintenanceCli(argv, { usage, requirePausedWrites, run, formatSummary }) {
	try {
		const migration = requirePausedWrites !== undefined;
		const options = parseArgs(argv, usage, migration);
		requirePausedWrites?.(options);
		process.env.XDG_CONFIG_HOME ??= path.resolve('.tmp/xdg');
		const { getPlatformProxy, unstable_readConfig } = await import('wrangler');
		const config = await unstable_readConfig({ config: options.configPath, env: options.environment });
		const { binding, bucket_name, remote } = getSelectedBucket(config, options.binding);
		const sidecarPrefix = resolveSidecarPrefix(config.vars?.SIDECAR_PREFIX, { strict: true });
		if (remote !== true && !options.allowLocal) {
			throw new Error(
				`Binding "${binding}" is not configured with remote = true. Add remote access in wrangler.toml or pass --allow-local for a local-only ${migration ? 'migration' : 'backfill'} run.`,
			);
		}

		const platform = await getPlatformProxy({ configPath: options.configPath, environment: options.environment });
		try {
			const bucket = platform.env[binding];
			if (!bucket || typeof bucket.list !== 'function') {
				throw new Error(`Binding "${binding}" is not available as an R2 bucket.`);
			}
			const summary = await run(bucket, { ...options, sidecarPrefix });
			process.stdout.write(`\n${formatSummary(summary, options.dryRun ? ' (planned)' : '')}
Conflicts: ${summary.conflicts}
Mode: ${options.dryRun ? 'dry-run' : 'apply'}
Binding: ${binding} (${bucket_name})
Sidecar prefix: ${sidecarPrefix}
\n`);
			if (summary.conflicts > 0) process.exitCode = 1;
		} finally {
			await platform.dispose();
		}
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}

export function normalizeResourcePath(resourcePath) {
	return String(resourcePath ?? '').replace(/^\/+|\/+$/g, '');
}

export function matchesPrefix(resourcePath, prefix) {
	return prefix === '' || resourcePath === prefix || resourcePath.startsWith(`${prefix}/`);
}

export async function* listAll(bucket, prefix, include = ['customMetadata']) {
	let cursor;
	do {
		const listing = await bucket.list({ cursor, include, prefix });
		yield* listing.objects;
		cursor = listing.truncated ? listing.cursor : undefined;
	} while (cursor !== undefined);
}

function escapeLogText(value) {
	return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (character) => {
		const codePoint = character.codePointAt(0).toString(16).padStart(4, '0');
		return `\\u${codePoint}`;
	});
}

export function formatLogLine(type, key, detail) {
	return `[${escapeLogText(type)}] ${escapeLogText(key)}${detail ? ` ${escapeLogText(detail)}` : ''}\n`;
}

export function logAction(type, key, detail) {
	process.stdout.write(formatLogLine(type, key, detail));
}
