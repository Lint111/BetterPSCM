/**
 * Concurrency-limited background task queue used to pre-populate caches
 * (working-copy diffs, changeset diffs) without blocking the UI thread or
 * starving the foreground `cm` calls that the status poller depends on.
 *
 * Design notes (see docs/plans/2026-05-24-0.7.1-cache-prewarm-design.md):
 *  - Tasks are keyed (K). Re-enqueuing the same key while it is queued or
 *    running is a no-op and returns the existing promise (dedupe).
 *  - Tasks never reject out of the queue. Errors are caught and logged via
 *    `logError`; the returned promise still resolves so callers can
 *    `await prewarmed` without try/catch.
 *  - `boost(key)` moves a queued entry to the head of the queue so that a
 *    user click on something we already chose to prewarm doesn't wait behind
 *    the rest of the batch.
 *  - When `maxQueueSize` is exceeded, the oldest still-queued entry is
 *    dropped (its promise resolves) to keep memory bounded under bursty
 *    polling loops.
 */
import { log, logError } from './logger';

export type PrewarmTask = () => Promise<unknown>;

export interface PrewarmQueueOptions {
	/** Maximum tasks running in parallel. Default 2. */
	concurrency?: number;
	/** Maximum queued (not yet running) tasks. Oldest is dropped when full. Default 200. */
	maxQueueSize?: number;
	/** Emit per-task trace lines via `log()`. Errors are always logged regardless. Default false. */
	debug?: boolean;
	/** Optional label used as a prefix for trace + error logs. */
	name?: string;
}

interface Entry {
	key: unknown;
	task: PrewarmTask;
	state: 'queued' | 'running' | 'settled';
	promise: Promise<void>;
	resolve: () => void;
}

export class PrewarmQueue<K> {
	private readonly entries = new Map<K, Entry>();
	private readonly order: K[] = [];
	private readonly concurrency: number;
	private readonly maxQueueSize: number;
	private readonly debug: boolean;
	private readonly name: string;
	private runningCount = 0;
	private disposed = false;

	constructor(options: PrewarmQueueOptions = {}) {
		this.concurrency = Math.max(1, options.concurrency ?? 2);
		this.maxQueueSize = Math.max(1, options.maxQueueSize ?? 200);
		this.debug = options.debug ?? false;
		this.name = options.name ?? 'PrewarmQueue';
	}

	/**
	 * Schedule a task for the given key. If the key is already queued or
	 * running, the existing promise is returned and the new `task` is dropped.
	 * The returned promise resolves once the task has settled (success, failure,
	 * or cancellation). It never rejects.
	 */
	enqueue(key: K, task: PrewarmTask): Promise<void> {
		if (this.disposed) return Promise.resolve();

		const existing = this.entries.get(key);
		if (existing) return existing.promise;

		let resolve!: () => void;
		const promise = new Promise<void>(r => { resolve = r; });
		const entry: Entry = { key, task, state: 'queued', promise, resolve };

		this.entries.set(key, entry);
		this.order.push(key);
		this.trace(`queued key=${String(key)} (pending=${this.pending}, running=${this.running})`);

		this.enforceQueueBudget();
		this.drain();
		return promise;
	}

	/**
	 * Move a queued entry to the head of the queue, so the next available
	 * worker picks it up. If the key is already running, returns its promise.
	 * Returns undefined if the key is unknown.
	 */
	boost(key: K): Promise<void> | undefined {
		const entry = this.entries.get(key);
		if (!entry) return undefined;
		if (entry.state === 'queued') {
			const idx = this.order.indexOf(key);
			if (idx > 0) {
				this.order.splice(idx, 1);
				this.order.unshift(key);
				this.trace(`boosted key=${String(key)}`);
			}
		}
		return entry.promise;
	}

	/**
	 * Cancel a queued entry. In-flight tasks are not interrupted — once a task
	 * has started, the queue has no way to stop it (cancelling `cm` mid-spawn
	 * could leave the workspace in a half-resolved state). Returns true if the
	 * entry existed and was queued.
	 */
	cancel(key: K): boolean {
		const entry = this.entries.get(key);
		if (!entry || entry.state !== 'queued') return false;
		this.removeFromOrder(key);
		this.entries.delete(key);
		entry.state = 'settled';
		entry.resolve();
		this.trace(`cancelled key=${String(key)}`);
		return true;
	}

	/** True if `key` is queued or running. */
	has(key: K): boolean {
		return this.entries.has(key);
	}

	/** Total tracked entries: queued + running. */
	get size(): number {
		return this.entries.size;
	}

	/** Entries not yet started. */
	get pending(): number {
		return this.order.length;
	}

	/** Entries currently executing. */
	get running(): number {
		return this.runningCount;
	}

	/**
	 * Iterate over all currently-tracked keys (queued and running). Used by
	 * callers that need to reconcile the queue against an external "still
	 * relevant" set — e.g. cancelling prewarm tasks for files that left the
	 * change set on the next status poll.
	 */
	keys(): IterableIterator<K> {
		return this.entries.keys() as IterableIterator<K>;
	}

	/**
	 * Resolve once every currently-tracked task has settled. New tasks can
	 * still be enqueued during the wait — the method only guarantees that
	 * the snapshot taken at each loop iteration has drained.
	 *
	 * Useful for:
	 *   - Graceful shutdown sequences ("finish current work, then exit").
	 *   - Integration tests that need to wait for the cache to fill before
	 *     making assertions.
	 */
	async waitForIdle(): Promise<void> {
		// Drain in waves — each pass awaits the current snapshot of entries.
		// If new tasks land during a wave they're picked up by the next.
		while (this.entries.size > 0) {
			const snapshot = [...this.entries.values()].map(e => e.promise);
			await Promise.all(snapshot);
		}
	}

	/**
	 * Cancel all queued entries. Tasks already running are left to finish
	 * naturally so we don't leak half-completed `cm` invocations.
	 */
	clear(): void {
		const queued = [...this.order];
		for (const key of queued) this.cancel(key);
	}

	/**
	 * Stop accepting new work and cancel everything queued. Idempotent.
	 */
	dispose(): void {
		this.disposed = true;
		this.clear();
	}

	private enforceQueueBudget(): void {
		while (this.order.length > this.maxQueueSize) {
			const oldest = this.order[0];
			this.trace(`dropped key=${String(oldest)} (queue over budget)`);
			this.cancel(oldest);
		}
	}

	private drain(): void {
		while (this.runningCount < this.concurrency && this.order.length > 0) {
			const key = this.order.shift()!;
			const entry = this.entries.get(key);
			if (!entry) continue;
			entry.state = 'running';
			this.runningCount++;
			this.runTask(entry);
		}
	}

	private async runTask(entry: Entry): Promise<void> {
		this.trace(`started key=${String(entry.key)}`);
		try {
			await entry.task();
			this.trace(`completed key=${String(entry.key)}`);
		} catch (err) {
			logError(`${this.name}: task failed for key=${String(entry.key)}`, err);
		} finally {
			this.runningCount--;
			entry.state = 'settled';
			this.entries.delete(entry.key as K);
			entry.resolve();
			if (!this.disposed) this.drain();
		}
	}

	private removeFromOrder(key: K): void {
		const idx = this.order.indexOf(key);
		if (idx !== -1) this.order.splice(idx, 1);
	}

	private trace(msg: string): void {
		if (this.debug) log(`[${this.name}] ${msg}`);
	}
}
