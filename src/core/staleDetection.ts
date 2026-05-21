import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { unlink } from 'fs/promises';
import { join } from 'path';
import { execCmToFile, execCmToFileWithContext } from './cmCli';
import { log } from '../util/logger';
import type { NormalizedChange } from './types';
import type { PlasticContext } from './context';

/** Batch size for parallel SHA-256 comparisons. Balances throughput against cm CLI load. */
export const STALE_DETECTION_BATCH_SIZE = 5;

/** Change types whose content can be stale (reported as modified but identical to base revision). */
export const STALE_CANDIDATE_CHANGE_TYPES = new Set<string>(['changed', 'checkedOut']);

/** Hash a file using streaming SHA-256 — no full content in memory. */
export function hashFile(filePath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = createHash('sha256');
		const stream = createReadStream(filePath);
		stream.on('data', (chunk) => hash.update(chunk));
		stream.on('end', () => resolve(hash.digest('hex')));
		stream.on('error', (err) => {
			// Guarantee file descriptor release on any error path. Node normally
			// auto-destroys on error, but being explicit is cheap insurance.
			stream.destroy();
			reject(err);
		});
	});
}

/** Options for `isFileStale`. */
export interface IsFileStaleOptions {
	/**
	 * When true, await the temp-file cleanup before resolving. Default is
	 * false — production callers don't need the unlink to finish before they
	 * get their boolean answer, so the fire-and-forget unlink keeps them
	 * fast.
	 *
	 * Tests that need to observe the file system state immediately after
	 * `isFileStale` returns must pass `awaitCleanup: true` to avoid racing
	 * the OS unlink syscall. Under heavy parallel load (e.g. the full vitest
	 * suite) a single event-loop tick is sometimes not enough for the
	 * fire-and-forget unlink to complete.
	 */
	awaitCleanup?: boolean;
}

/**
 * Check if a file is stale by comparing its SHA-256 hash against
 * the base revision fetched via `cm cat` (streamed to temp file for raw bytes).
 *
 * Returns true only when hashes match. Any error (missing base, cm failure)
 * returns false — the safe default is "assume changed". Errors are logged
 * so genuine bugs remain visible in the output channel.
 *
 * When `ctx` is provided, the underlying `cm cat` call is scoped to that
 * context — useful when multiple workspaces share the same Node process.
 * Without `ctx`, the call falls back to the module-level cm globals
 * (legacy path for callers that have not migrated to PlasticContext).
 */
export async function isFileStale(
	filePath: string,
	wsRoot: string,
	ctx?: PlasticContext,
	options?: IsFileStaleOptions,
): Promise<boolean> {
	try {
		const absPath = join(wsRoot, filePath);
		const baseTempPath = ctx
			? await execCmToFileWithContext(ctx, ['cat', filePath, '--raw'])
			: await execCmToFile(['cat', filePath, '--raw']);
		if (!baseTempPath) return false;
		try {
			const [workHash, baseHash] = await Promise.all([
				hashFile(absPath),
				hashFile(baseTempPath),
			]);
			return workHash === baseHash;
		} finally {
			// Default: fire-and-forget so callers don't pay the syscall latency.
			// `awaitCleanup: true` makes the cleanup observable from the caller
			// — used by tests that need to assert the file is gone, and any
			// future caller that wants the temp file's slot reclaimed before
			// continuing (e.g. tight loops doing many checks back-to-back).
			if (options?.awaitCleanup) {
				await unlink(baseTempPath).catch(() => {});
			} else {
				unlink(baseTempPath).catch(() => {});
			}
		}
	} catch (err) {
		log(`[isFileStale] "${filePath}" → assuming changed after error: ${err instanceof Error ? err.message : String(err)}`);
		return false;
	}
}

/** Result of a stale-detection sweep over a list of changes. */
export interface StaleDetectionResult {
	/** Paths whose content is byte-identical to the base revision. */
	stalePaths: string[];
	/** Paths that were scanned but had real content differences. */
	trulyChangedPaths: string[];
	/** Paths that were skipped entirely (non-candidate changeType, directories, etc.). */
	skippedPaths: string[];
}

/**
 * Scan a set of changes and identify which ones are stale via content hash comparison.
 * Only file-type changes with a candidate changeType (changed, checkedOut) are scanned.
 * Added, deleted, moved, and private files are returned in `skippedPaths`.
 *
 * Pass `ctx` to scope the `cm cat` calls to a specific PlasticContext —
 * required when this module is invoked from a code path that owns its own
 * context rather than relying on the module-level cm globals.
 */
export async function detectStaleChanges(
	changes: readonly NormalizedChange[],
	wsRoot: string,
	ctx?: PlasticContext,
): Promise<StaleDetectionResult> {
	const stalePaths: string[] = [];
	const trulyChangedPaths: string[] = [];
	const skippedPaths: string[] = [];

	const candidates: string[] = [];
	for (const change of changes) {
		if (change.dataType !== 'File' || !STALE_CANDIDATE_CHANGE_TYPES.has(change.changeType)) {
			skippedPaths.push(change.path);
			continue;
		}
		candidates.push(change.path);
	}

	for (let i = 0; i < candidates.length; i += STALE_DETECTION_BATCH_SIZE) {
		const batch = candidates.slice(i, i + STALE_DETECTION_BATCH_SIZE);
		const results = await Promise.all(
			batch.map(async (filePath) => ({
				filePath,
				stale: await isFileStale(filePath, wsRoot, ctx),
			})),
		);
		for (const { filePath, stale } of results) {
			if (stale) {
				stalePaths.push(filePath);
			} else {
				trulyChangedPaths.push(filePath);
			}
		}
	}

	return { stalePaths, trulyChangedPaths, skippedPaths };
}
