import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DiffPrewarmer } from '../../../src/scm/diffPrewarmer';
import type { NormalizedChange, StatusChangeType } from '../../../src/core/types';

vi.mock('../../../src/util/logger', () => ({
	log: vi.fn(),
	logError: vi.fn(),
}));

function change(path: string, changeType: StatusChangeType = 'changed'): NormalizedChange {
	return { path, changeType, dataType: 'File' };
}

/** Defer helper — lets a test hold a warm() call open. */
function defer<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>(r => { resolve = r; });
	return { promise, resolve };
}

/** Drain microtasks. Vitest's fake timers don't tick `await Promise.resolve()`. */
async function flush(times = 10): Promise<void> {
	for (let i = 0; i < times; i++) await Promise.resolve();
}

describe('DiffPrewarmer', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('enqueues a warm call for each diffable change', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const prewarmer = new DiffPrewarmer(warm);

		prewarmer.onStatusChanged([
			change('a.ts'),
			change('b.ts', 'checkedOut'),
			change('c.ts', 'moved'),
		]);

		await flush();
		expect(warm).toHaveBeenCalledTimes(3);
		expect(warm.mock.calls.map(c => c[0].path)).toEqual(['a.ts', 'b.ts', 'c.ts']);
	});

	it('skips change types without a base revision', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const prewarmer = new DiffPrewarmer(warm);

		prewarmer.onStatusChanged([
			change('added.ts', 'added'),
			change('deleted.ts', 'deleted'),
			change('locallyDeleted.ts', 'locallyDeleted'),
			change('changed.ts', 'changed'),
		]);

		await flush();
		expect(warm).toHaveBeenCalledTimes(1);
		expect(warm.mock.calls[0][0].path).toBe('changed.ts');
	});

	it('dedupes while a task is still in flight (re-enqueue is a no-op)', async () => {
		// The queue's contract: re-enqueuing the same key while it is queued
		// or running is a no-op. Production relies on this when the status
		// poller fires faster than cm can return.
		const gate = defer();
		const warm = vi.fn().mockImplementation(() => gate.promise);
		const prewarmer = new DiffPrewarmer(warm, { concurrency: 1 });

		prewarmer.onStatusChanged([change('a.ts')]);
		await flush();
		// 'a' is now running, holding the gate. Re-poll with the same change.
		prewarmer.onStatusChanged([change('a.ts')]);
		prewarmer.onStatusChanged([change('a.ts')]);
		await flush();

		expect(warm).toHaveBeenCalledTimes(1);

		gate.resolve();
		await flush();
	});

	it('re-enqueues on a subsequent poll AFTER the prior task completed', async () => {
		// Cross-poll dedupe is the WARM CALLBACK's job (it checks its own
		// cache and short-circuits). The queue itself happily re-runs after
		// settle — this test pins that contract so we don't accidentally add
		// cross-poll dedupe at the queue layer and break callers that rely on
		// "run every poll, the callback decides whether to do real work".
		const warm = vi.fn().mockResolvedValue(undefined);
		const prewarmer = new DiffPrewarmer(warm);

		prewarmer.onStatusChanged([change('a.ts')]);
		await flush();
		expect(warm).toHaveBeenCalledTimes(1);

		prewarmer.onStatusChanged([change('a.ts')]);
		await flush();
		expect(warm).toHaveBeenCalledTimes(2);
	});

	it('cancels queued tasks for paths that leave the change set', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation((c: NormalizedChange) => {
			return c.path === 'a.ts' ? gate.promise : Promise.resolve();
		});
		const prewarmer = new DiffPrewarmer(warm, { concurrency: 1 });

		prewarmer.onStatusChanged([change('a.ts'), change('b.ts'), change('c.ts')]);
		await flush();
		// 'a' is running, 'b' and 'c' are queued.

		prewarmer.onStatusChanged([change('a.ts')]);
		// b and c should have been cancelled — neither has started yet.
		expect(prewarmer.has('b.ts')).toBe(false);
		expect(prewarmer.has('c.ts')).toBe(false);

		gate.resolve();
		await flush();
		// 'a' finished; b/c never ran.
		const calledPaths = warm.mock.calls.map(c => c[0].path);
		expect(calledPaths).toEqual(['a.ts']);
	});

	it('does nothing when disabled', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const prewarmer = new DiffPrewarmer(warm, { enabled: false });

		prewarmer.onStatusChanged([change('a.ts'), change('b.ts')]);
		await flush();
		expect(warm).not.toHaveBeenCalled();
	});

	it('setEnabled(false) clears the queue and stops processing', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation(() => gate.promise);
		const prewarmer = new DiffPrewarmer(warm, { concurrency: 1 });

		prewarmer.onStatusChanged([change('a.ts'), change('b.ts'), change('c.ts')]);
		await flush();

		prewarmer.setEnabled(false);
		expect(prewarmer.has('b.ts')).toBe(false);
		expect(prewarmer.has('c.ts')).toBe(false);

		// New status change while disabled is a no-op.
		prewarmer.onStatusChanged([change('d.ts')]);
		await flush();
		expect(prewarmer.has('d.ts')).toBe(false);

		gate.resolve();
	});

	it('setEnabled(true) resumes accepting new work', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const prewarmer = new DiffPrewarmer(warm, { enabled: false });

		prewarmer.onStatusChanged([change('a.ts')]);
		await flush();
		expect(warm).not.toHaveBeenCalled();

		prewarmer.setEnabled(true);
		prewarmer.onStatusChanged([change('a.ts')]);
		await flush();
		expect(warm).toHaveBeenCalledTimes(1);
	});

	it('clear() cancels all queued tasks but leaves the prewarmer enabled', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation((c: NormalizedChange) => {
			return c.path === 'a.ts' ? gate.promise : Promise.resolve();
		});
		const prewarmer = new DiffPrewarmer(warm, { concurrency: 1 });

		prewarmer.onStatusChanged([change('a.ts'), change('b.ts'), change('c.ts')]);
		await flush();

		prewarmer.clear();
		expect(prewarmer.has('b.ts')).toBe(false);
		expect(prewarmer.has('c.ts')).toBe(false);

		// Still accepts work — clear() is not setEnabled(false).
		prewarmer.onStatusChanged([change('d.ts')]);
		await flush();
		// 'a' is still running so 'd' is queued behind it.
		expect(prewarmer.has('d.ts')).toBe(true);

		gate.resolve();
		await flush();
		expect(warm.mock.calls.map(c => c[0].path)).toEqual(['a.ts', 'd.ts']);
	});

	it('invalidate(path) drops a queued entry', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation((c: NormalizedChange) => {
			return c.path === 'a.ts' ? gate.promise : Promise.resolve();
		});
		const prewarmer = new DiffPrewarmer(warm, { concurrency: 1 });

		prewarmer.onStatusChanged([change('a.ts'), change('b.ts')]);
		await flush();

		prewarmer.invalidate('b.ts');
		expect(prewarmer.has('b.ts')).toBe(false);

		gate.resolve();
		await flush();
		expect(warm.mock.calls.map(c => c[0].path)).toEqual(['a.ts']);
	});

	it('passes the full NormalizedChange to the warm callback', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const prewarmer = new DiffPrewarmer(warm);

		const movedChange: NormalizedChange = {
			path: 'new/path.ts',
			changeType: 'moved',
			dataType: 'File',
			sourcePath: 'old/path.ts',
			revisionGuid: 'rev-guid-123',
		};

		prewarmer.onStatusChanged([movedChange]);
		await flush();
		expect(warm).toHaveBeenCalledWith(movedChange);
	});

	it('survives a warm() rejection and continues processing other entries', async () => {
		const warm = vi.fn().mockImplementation((c: NormalizedChange) => {
			return c.path === 'a.ts' ? Promise.reject(new Error('boom')) : Promise.resolve();
		});
		const prewarmer = new DiffPrewarmer(warm, { concurrency: 1 });

		prewarmer.onStatusChanged([change('a.ts'), change('b.ts')]);
		await flush();
		expect(warm).toHaveBeenCalledTimes(2);
	});

	it('dispose() drops queued work and ignores subsequent polls', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation(() => gate.promise);
		const prewarmer = new DiffPrewarmer(warm, { concurrency: 1 });

		prewarmer.onStatusChanged([change('a.ts'), change('b.ts')]);
		await flush();

		prewarmer.dispose();
		expect(prewarmer.has('b.ts')).toBe(false);

		prewarmer.onStatusChanged([change('c.ts')]);
		await flush();
		expect(prewarmer.has('c.ts')).toBe(false);

		gate.resolve();
	});
});
