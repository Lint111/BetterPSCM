/**
 * Persistent record of the most recent merge operation.
 *
 * Why this exists (F6 + F9):
 *   After `cm merge --to=<dst>` runs, `cm status` does NOT surface the files
 *   the merge engine touched. With destination-bias auto-resolution that's
 *   especially dangerous — the workspace looks clean even though the merge
 *   may have silently dropped (or applied) source-side changes. The 2026-05-21
 *   dispatch doc captured this as F6 (status invisible) and F9 (no MCP path
 *   to inspect / resolve / abort in-flight conflicts).
 *
 *   This store records the merge's effect alongside the workspace so:
 *     - `bpscm_status includeRecentMerge=true` can augment cm's output with
 *       the merge-touched files cm omits.
 *     - `bpscm_list_pending_merges` / `bpscm_get_merge_contributors` /
 *       `bpscm_resolve_conflict` / `bpscm_abort_merge` have a structured
 *       record to operate on.
 *
 * Layout:
 *   <workspaceRoot>/.plastic/bpscm/last-merge.json
 *
 * The `.plastic/` directory is already part of every Plastic workspace, so we
 * piggy-back on it instead of writing alongside user code. A `bpscm/` subdir
 * keeps our state separate from cm's own metadata. The store is per-workspace
 * (no global state), so concurrent backends operating on different workspaces
 * don't collide.
 */

import { readFile, writeFile, mkdir, unlink, access } from 'fs/promises';
import { dirname, join } from 'path';
import { log, logError } from '../util/logger';
import type { MergeConflictInfo, MergeHunk, MergeStrategy } from './types';

/** Bumped when the on-disk shape changes incompatibly. */
const STORE_VERSION = 1;

/** Path of the store file, relative to a workspace root. */
const STORE_REL_PATH = '.plastic/bpscm/last-merge.json';

/**
 * On-disk record. Mirrors `MergeResult` plus inputs and metadata so the
 * record is self-contained — callers don't need additional context to act on it.
 */
export interface PendingMergeRecord {
	version: typeof STORE_VERSION;
	timestamp: string;          // ISO8601 — when the merge ran
	sourceBranch: string;
	targetBranch: string;
	strategy: MergeStrategy;
	changesetId: number;        // 0 when the merge was workspace-only (no commit)
	conflicts: MergeConflictInfo[];      // unresolved at write time
	autoResolved: MergeConflictInfo[];   // auto-resolved at write time
	mergedPaths: string[];               // every touched path the engine reported
	/**
	 * F17 (D4, 0.7.0): per-file hunk-level resolution decisions parsed
	 * from cm merge `--printcontributors`. Keyed by the normalized
	 * server-relative path. Absent when --printcontributors emitted no
	 * recognised contributor lines (older cm versions, or strategies
	 * that didn't produce per-hunk output like keepSource/keepDestination
	 * where the resolution is trivially wholesale-file).
	 */
	mergeHunksByPath?: Record<string, MergeHunk[]>;
}

function storePath(workspaceRoot: string): string {
	return join(workspaceRoot, STORE_REL_PATH);
}

/**
 * Persist a merge record. Creates parent directories as needed; overwrites
 * any prior record (only one in-flight merge is tracked at a time).
 *
 * Best-effort: on failure we log and return false rather than throw, so a
 * persistence hiccup doesn't tear down a successful merge.
 */
export async function writePendingMerge(
	workspaceRoot: string,
	record: Omit<PendingMergeRecord, 'version' | 'timestamp'>,
): Promise<boolean> {
	const file = storePath(workspaceRoot);
	const fullRecord: PendingMergeRecord = {
		version: STORE_VERSION,
		timestamp: new Date().toISOString(),
		...record,
	};
	try {
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, JSON.stringify(fullRecord, null, 2) + '\n', 'utf8');
		log(`[pendingMerge] wrote ${file} (${record.mergedPaths.length} paths, ${record.conflicts.length} unresolved)`);
		return true;
	} catch (err) {
		logError(`[pendingMerge] failed to write ${file}`, err);
		return false;
	}
}

/**
 * Read the current pending merge record. Returns undefined when no record
 * exists (no in-flight merge tracked) — never throws on missing file.
 *
 * Validates the version field so we can refuse to operate on a record from
 * a future BetterSCM version. The conservative read avoids accidentally
 * corrupting a record written by a tool we don't understand.
 */
export async function readPendingMerge(workspaceRoot: string): Promise<PendingMergeRecord | undefined> {
	const file = storePath(workspaceRoot);
	try {
		await access(file);
	} catch {
		return undefined;
	}
	try {
		const raw = await readFile(file, 'utf8');
		const parsed = JSON.parse(raw);
		if (parsed?.version !== STORE_VERSION) {
			log(`[pendingMerge] refusing record with unknown version=${parsed?.version}`);
			return undefined;
		}
		return parsed as PendingMergeRecord;
	} catch (err) {
		logError(`[pendingMerge] failed to read ${file}`, err);
		return undefined;
	}
}

/**
 * Delete the pending merge record (idempotent). Callers invoke this after
 * the merge state is no longer in-flight — either committed and behind us
 * (next checkin), or aborted via `bpscm_abort_merge`.
 */
export async function clearPendingMerge(workspaceRoot: string): Promise<void> {
	const file = storePath(workspaceRoot);
	try {
		await unlink(file);
		log(`[pendingMerge] cleared ${file}`);
	} catch (err: unknown) {
		const e = err as NodeJS.ErrnoException;
		if (e?.code === 'ENOENT') return;  // already absent — no-op
		logError(`[pendingMerge] failed to clear ${file}`, err);
	}
}

/**
 * Update a single conflict's resolution in the persisted record. Returns
 * true when the conflict was found and the file was rewritten; false when
 * no conflict matched (the record may be stale or the path mistyped).
 *
 * Used by `resolveConflict` to keep the persisted state honest as the
 * caller walks through unresolved conflicts one at a time.
 */
export async function updatePendingConflictResolution(
	workspaceRoot: string,
	path: string,
	resolution: MergeConflictInfo['resolution'],
): Promise<boolean> {
	const record = await readPendingMerge(workspaceRoot);
	if (!record) return false;
	const idx = record.conflicts.findIndex((c) => c.path === path);
	if (idx < 0) return false;
	const [moved] = record.conflicts.splice(idx, 1);
	moved.resolution = resolution;
	record.autoResolved.push(moved);
	try {
		await writeFile(storePath(workspaceRoot), JSON.stringify(record, null, 2) + '\n', 'utf8');
		return true;
	} catch (err) {
		logError(`[pendingMerge] failed to update conflict resolution`, err);
		return false;
	}
}

/** Exported for tests so they don't have to recompute the path. */
export const PENDING_MERGE_REL_PATH = STORE_REL_PATH;
