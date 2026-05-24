/**
 * Caches `getWorkcopyDiff(path, 'base')` results so the background prewarmer
 * (T2 in docs/plans/2026-05-24-0.7.1-cache-prewarm-design.md) can pre-populate
 * the diff for every changed file after each status poll, and a subsequent
 * user click on that file returns instantly.
 *
 * Only the `against: 'base'` flavor is cached. mergeSrc / mergeDst are rare,
 * keyed off a separate pending-merge record (whose mtime we'd also have to
 * track), and not on the hot click path — they stay uncached for now.
 *
 * ## Correctness guard
 *
 * The cache stores the workcopy file's mtime + size at the moment we cached
 * the diff. `get()` re-stats the file and only returns the cached entry when
 * mtime AND size still match. This means:
 *
 *   - If the user edits a cached file, the next `get()` sees a new mtime →
 *     auto-misses → caller recomputes. We don't need the upstream invalidator
 *     to be perfect; the stat check is the backstop.
 *   - If invalidate() is called explicitly (status detects change, branch
 *     switch), the entry is dropped immediately so we don't keep stale bytes
 *     in memory.
 *
 * ## Path keying
 *
 * Workspace-relative, forward-slash normalized. Absolute paths inside the
 * workspace are stripped to the relative form. We deliberately do NOT lower-
 * case the key — `cm status` always emits the same casing for the same file,
 * and lowercasing would mask real bugs where two casings refer to the same
 * file.
 */
import { stat } from 'fs/promises';
import { isAbsolute, join } from 'path';
import { LruCache } from '../util/cache';
import { normalizePath } from '../util/path';
import type { WorkcopyDiff } from '../core/types';

interface CachedEntry {
	result: WorkcopyDiff;
	workcopyMtimeMs: number;
	workcopyBytes: number;
}

export interface WorkcopyDiffCacheOptions {
	/** Max entries before LRU eviction kicks in. Default 50. */
	maxSize?: number;
}

export class WorkcopyDiffCache {
	private readonly cache: LruCache<string, CachedEntry>;
	private workspaceRoot: string;

	constructor(workspaceRoot: string, options: WorkcopyDiffCacheOptions = {}) {
		this.cache = new LruCache<string, CachedEntry>(Math.max(1, options.maxSize ?? 50));
		this.workspaceRoot = normalizePath(workspaceRoot);
	}

	/**
	 * Return the cached diff for `path` iff the workcopy file's mtime and size
	 * still match what we recorded when caching. A mismatch (file edited,
	 * deleted, or replaced) returns undefined and the stale entry is dropped.
	 */
	async get(path: string): Promise<WorkcopyDiff | undefined> {
		const key = this.toKey(path);
		const entry = this.cache.get(key);
		if (!entry) return undefined;

		try {
			const st = await stat(this.absolutize(key));
			if (st.mtimeMs !== entry.workcopyMtimeMs || st.size !== entry.workcopyBytes) {
				this.cache.delete(key);
				return undefined;
			}
			return entry.result;
		} catch {
			// File vanished or unreadable — drop the cached entry.
			this.cache.delete(key);
			return undefined;
		}
	}

	/**
	 * Store a diff for `path` along with the workcopy file's current mtime
	 * and size. Skips storage if the file can't be stat'd (a vanished file
	 * means the cached diff would never validate anyway).
	 */
	async set(path: string, result: WorkcopyDiff): Promise<void> {
		const key = this.toKey(path);
		try {
			const st = await stat(this.absolutize(key));
			this.cache.set(key, {
				result,
				workcopyMtimeMs: st.mtimeMs,
				workcopyBytes: st.size,
			});
		} catch {
			// Don't cache results for files we can't stat — the validator
			// would auto-evict on first get() anyway.
		}
	}

	/** Drop the cached entry for `path`, if any. */
	invalidate(path: string): boolean {
		return this.cache.delete(this.toKey(path));
	}

	/** Drop every cached entry. Use on branch switch. */
	clear(): void {
		this.cache.clear();
	}

	/**
	 * Update the workspace root the cache resolves relative paths against.
	 * Clears the cache since stored mtime/size were measured against the old
	 * root and may not match files under the new one.
	 */
	setWorkspaceRoot(root: string): void {
		const next = normalizePath(root);
		if (next === this.workspaceRoot) return;
		this.workspaceRoot = next;
		this.cache.clear();
	}

	get size(): number {
		return this.cache.size;
	}

	/** Test seam — true if the key is currently present without re-statting. */
	has(path: string): boolean {
		return this.cache.has(this.toKey(path));
	}

	private toKey(path: string): string {
		const normalized = normalizePath(path);
		if (isAbsolute(normalized) && this.workspaceRoot) {
			const root = this.workspaceRoot.endsWith('/') ? this.workspaceRoot : this.workspaceRoot + '/';
			if (normalized.startsWith(root)) return normalized.substring(root.length);
		}
		return normalized;
	}

	private absolutize(relKey: string): string {
		if (isAbsolute(relKey)) return relKey;
		return this.workspaceRoot ? join(this.workspaceRoot, relKey) : relKey;
	}
}
