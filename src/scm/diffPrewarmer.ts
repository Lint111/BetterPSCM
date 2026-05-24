/**
 * Background prewarmer that populates the diff-content cache for every
 * changed file the SCM provider currently sees. The user's first click on a
 * file in the Changes / Staged groups then hits the cache instead of paying
 * the ~100–300ms `cm find revision` + `cm cat` round-trip.
 *
 * Owner: `PlasticScmProvider` calls `onStatusChanged(currentChanges)` after
 * each successful status poll. The prewarmer:
 *
 *   1. Filters to change types that actually have a base revision to diff
 *      against (DIFF_CHANGE_TYPES — added/deleted/locallyDeleted are skipped
 *      because they wouldn't open a diff editor anyway).
 *   2. Cancels queued prewarm tasks for paths that left the change set on
 *      this poll — no point fetching base bytes for a file the user can't
 *      click anymore.
 *   3. Enqueues a prewarm task for every remaining path that isn't already
 *      queued or running. The actual cache-warm work is supplied by the
 *      caller as a `warm(change)` callback so this class stays vscode-free
 *      and easy to unit-test.
 *
 * Cancellation note: tasks already running cannot be interrupted (cm spawn
 * mid-flight). The cancellation only affects queued tasks. See
 * `PrewarmQueue.cancel` for the rationale.
 */
import { PrewarmQueue } from '../util/prewarmQueue';
import { DIFF_CHANGE_TYPES } from '../core/safety';
import type { NormalizedChange } from '../core/types';

export type DiffWarmTask = (change: NormalizedChange) => Promise<unknown>;

export interface DiffPrewarmerOptions {
	concurrency?: number;
	maxQueueSize?: number;
	enabled?: boolean;
	debug?: boolean;
}

export class DiffPrewarmer {
	private readonly queue: PrewarmQueue<string>;
	private enabled: boolean;

	constructor(
		private readonly warm: DiffWarmTask,
		options: DiffPrewarmerOptions = {},
	) {
		this.queue = new PrewarmQueue<string>({
			concurrency: options.concurrency,
			maxQueueSize: options.maxQueueSize,
			debug: options.debug,
			name: 'DiffPrewarm',
		});
		this.enabled = options.enabled ?? true;
	}

	/**
	 * Reconcile the prewarm queue against the latest change set. Cancels
	 * queued tasks for paths that are gone, enqueues prewarm tasks for new
	 * diffable paths.
	 */
	onStatusChanged(changes: readonly NormalizedChange[]): void {
		if (!this.enabled) return;

		const diffable = changes.filter(c => DIFF_CHANGE_TYPES.has(c.changeType));
		const activePaths = new Set(diffable.map(c => c.path));

		// Cancel queue entries for paths no longer present. Iterate a snapshot
		// since `cancel` mutates the underlying map.
		for (const key of [...this.queue.keys()]) {
			if (!activePaths.has(key)) this.queue.cancel(key);
		}

		// Enqueue new diffable paths. PrewarmQueue dedupes against in-flight
		// and queued entries by key, so re-enqueuing on every poll is safe.
		for (const change of diffable) {
			this.queue.enqueue(change.path, () => this.warm(change));
		}
	}

	/** Drop a single path from the queue. Use on file-save / explicit invalidation. */
	invalidate(path: string): void {
		this.queue.cancel(path);
	}

	/**
	 * Cancel all queued tasks. Use on branch switch — the entire change set
	 * is about to be replaced and the queued base-revision fetches would
	 * resolve to stale revspecs.
	 */
	clear(): void {
		this.queue.clear();
	}

	setEnabled(enabled: boolean): void {
		if (this.enabled === enabled) return;
		this.enabled = enabled;
		if (!enabled) this.queue.clear();
	}

	/** Test introspection — number of queued + running tasks. */
	get size(): number {
		return this.queue.size;
	}

	/** Test introspection — true if `path` is queued or running. */
	has(path: string): boolean {
		return this.queue.has(path);
	}

	/** Resolve once all queued + running tasks have settled. Pass-through to `PrewarmQueue.waitForIdle`. */
	waitForIdle(): Promise<void> {
		return this.queue.waitForIdle();
	}

	dispose(): void {
		this.queue.dispose();
	}
}
