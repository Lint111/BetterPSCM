/**
 * Background prewarmer for the history graph's per-changeset diff data
 * (T3 of docs/plans/2026-05-24-0.7.1-cache-prewarm-design.md).
 *
 * After the graph renders, the caller passes the top-N visible rows in. The
 * prewarmer enqueues a `warm(csId, parentId)` task for each entry that isn't
 * already queued or running. The supplied callback is expected to dedupe
 * against the existing `LruCache<number, ...>` so we never re-fetch a diff
 * that's already cached.
 *
 * On the next render (filter change, search applied, refresh): the new
 * visible set is reconciled — keys that left the window get their queued
 * task cancelled so the worker pool isn't tied up fetching diffs the user
 * can't see anymore.
 *
 * Mirrors `DiffPrewarmer` in shape but keys on `number` (changeset ID) and
 * passes both id + parent to the warm callback. They aren't generalized
 * because the divergence is small and two named classes are clearer than
 * one generic with extractor callbacks.
 */
import { PrewarmQueue } from '../util/prewarmQueue';

export type ChangesetWarmTask = (changesetId: number, parentId: number) => Promise<unknown>;

export interface VisibleChangeset {
	id: number;
	/** Parent changeset ID — 0 or missing means "use id-1 as the fallback diff base". */
	parent: number;
}

export interface ChangesetPrewarmerOptions {
	concurrency?: number;
	maxQueueSize?: number;
	enabled?: boolean;
	debug?: boolean;
}

export class ChangesetPrewarmer {
	private readonly queue: PrewarmQueue<number>;
	private enabled: boolean;

	constructor(
		private readonly warm: ChangesetWarmTask,
		options: ChangesetPrewarmerOptions = {},
	) {
		this.queue = new PrewarmQueue<number>({
			concurrency: options.concurrency,
			maxQueueSize: options.maxQueueSize,
			debug: options.debug,
			name: 'ChangesetPrewarm',
		});
		this.enabled = options.enabled ?? true;
	}

	/**
	 * Update the prewarmer with the current visible window. Pass at most N
	 * entries — the caller decides N (default 10 in the design doc). Cancels
	 * queue entries for changesets that left the window, enqueues new ones.
	 */
	onVisibleChangesetsChanged(visible: readonly VisibleChangeset[]): void {
		if (!this.enabled) return;

		const activeIds = new Set(visible.map(v => v.id));

		// Snapshot the keys before cancelling — `cancel` mutates the underlying map.
		for (const key of [...this.queue.keys()]) {
			if (!activeIds.has(key)) this.queue.cancel(key);
		}

		for (const cs of visible) {
			const parent = cs.parent && cs.parent > 0 ? cs.parent : Math.max(cs.id - 1, 0);
			this.queue.enqueue(cs.id, () => this.warm(cs.id, parent));
		}
	}

	invalidate(csId: number): void {
		this.queue.cancel(csId);
	}

	clear(): void {
		this.queue.clear();
	}

	setEnabled(enabled: boolean): void {
		if (this.enabled === enabled) return;
		this.enabled = enabled;
		if (!enabled) this.queue.clear();
	}

	get size(): number {
		return this.queue.size;
	}

	has(csId: number): boolean {
		return this.queue.has(csId);
	}

	/** Resolve once all queued + running tasks have settled. */
	waitForIdle(): Promise<void> {
		return this.queue.waitForIdle();
	}

	dispose(): void {
		this.queue.dispose();
	}
}
