import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChangesetPrewarmer, type VisibleChangeset } from '../../../src/views/changesetPrewarmer';

vi.mock('../../../src/util/logger', () => ({
	log: vi.fn(),
	logError: vi.fn(),
}));

function cs(id: number, parent = id - 1): VisibleChangeset {
	return { id, parent };
}

function defer<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>(r => { resolve = r; });
	return { promise, resolve };
}

async function flush(times = 10): Promise<void> {
	for (let i = 0; i < times; i++) await Promise.resolve();
}

describe('ChangesetPrewarmer', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('enqueues a warm task for each visible changeset', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const p = new ChangesetPrewarmer(warm);

		p.onVisibleChangesetsChanged([cs(100), cs(99), cs(98)]);
		await flush();

		expect(warm).toHaveBeenCalledTimes(3);
		const ids = warm.mock.calls.map(c => c[0]);
		expect(ids).toEqual([100, 99, 98]);
	});

	it('passes (id, parent) where parent comes from the visible row', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const p = new ChangesetPrewarmer(warm);

		p.onVisibleChangesetsChanged([
			{ id: 200, parent: 195 }, // merge commit — parent isn't id-1
			{ id: 199, parent: 198 },
		]);
		await flush();

		expect(warm).toHaveBeenCalledWith(200, 195);
		expect(warm).toHaveBeenCalledWith(199, 198);
	});

	it('falls back to id-1 when parent is missing or 0', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const p = new ChangesetPrewarmer(warm);

		p.onVisibleChangesetsChanged([
			{ id: 50, parent: 0 },
			{ id: 1, parent: 0 }, // root-ish — id-1 = 0 is fine
		]);
		await flush();

		expect(warm).toHaveBeenCalledWith(50, 49);
		expect(warm).toHaveBeenCalledWith(1, 0);
	});

	it('dedupes while a task is still in flight (re-enqueue is a no-op)', async () => {
		// Same in-flight dedupe contract as the queue itself — the production
		// dedupe across renders comes from the warm callback's `diffCache.has`
		// check, not from the queue.
		const gate = defer();
		const warm = vi.fn().mockImplementation((id: number) => {
			return id === 100 ? gate.promise : Promise.resolve();
		});
		const p = new ChangesetPrewarmer(warm, { concurrency: 1 });

		p.onVisibleChangesetsChanged([cs(100), cs(99)]);
		await flush();
		// 100 is running, 99 is queued. Re-render with the same window.
		p.onVisibleChangesetsChanged([cs(100), cs(99)]);
		p.onVisibleChangesetsChanged([cs(100), cs(99)]);
		await flush();

		// 100 ran once (still in flight), 99 was queued only once.
		expect(warm).toHaveBeenCalledTimes(1);
		expect(warm).toHaveBeenCalledWith(100, 99);

		gate.resolve();
		await flush();
		// After 100 settled, 99 picked up. Total calls = 2 (one per cs).
		expect(warm).toHaveBeenCalledTimes(2);
	});

	it('re-enqueues a changeset on a subsequent render AFTER its prior task settled', async () => {
		// Cross-render dedupe is the warm callback's responsibility (it owns
		// the immutable `LruCache<number, ...>` and short-circuits on hit).
		// This test pins that the queue itself does NOT pretend to dedupe
		// across settled tasks.
		const warm = vi.fn().mockResolvedValue(undefined);
		const p = new ChangesetPrewarmer(warm);

		p.onVisibleChangesetsChanged([cs(100)]);
		await flush();
		expect(warm).toHaveBeenCalledTimes(1);

		p.onVisibleChangesetsChanged([cs(100)]);
		await flush();
		expect(warm).toHaveBeenCalledTimes(2);
	});

	it('cancels queued entries that leave the visible window', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation((id: number) => {
			return id === 100 ? gate.promise : Promise.resolve();
		});
		const p = new ChangesetPrewarmer(warm, { concurrency: 1 });

		p.onVisibleChangesetsChanged([cs(100), cs(99), cs(98)]);
		await flush();
		// 100 is running; 99 and 98 are queued.

		p.onVisibleChangesetsChanged([cs(100)]);
		expect(p.has(99)).toBe(false);
		expect(p.has(98)).toBe(false);

		gate.resolve();
		await flush();
		const ids = warm.mock.calls.map(c => c[0]);
		expect(ids).toEqual([100]);
	});

	it('respects enabled=false from construction', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const p = new ChangesetPrewarmer(warm, { enabled: false });

		p.onVisibleChangesetsChanged([cs(10), cs(9)]);
		await flush();
		expect(warm).not.toHaveBeenCalled();
	});

	it('setEnabled(false) clears the queue and ignores further windows', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation(() => gate.promise);
		const p = new ChangesetPrewarmer(warm, { concurrency: 1 });

		p.onVisibleChangesetsChanged([cs(10), cs(9), cs(8)]);
		await flush();

		p.setEnabled(false);
		expect(p.has(9)).toBe(false);
		expect(p.has(8)).toBe(false);

		p.onVisibleChangesetsChanged([cs(7)]);
		await flush();
		expect(p.has(7)).toBe(false);

		gate.resolve();
	});

	it('setEnabled(true) resumes accepting work', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const p = new ChangesetPrewarmer(warm, { enabled: false });

		p.onVisibleChangesetsChanged([cs(10)]);
		await flush();
		expect(warm).not.toHaveBeenCalled();

		p.setEnabled(true);
		p.onVisibleChangesetsChanged([cs(10)]);
		await flush();
		expect(warm).toHaveBeenCalledTimes(1);
	});

	it('clear() cancels queued tasks but keeps the prewarmer active', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation((id: number) => {
			return id === 10 ? gate.promise : Promise.resolve();
		});
		const p = new ChangesetPrewarmer(warm, { concurrency: 1 });

		p.onVisibleChangesetsChanged([cs(10), cs(9), cs(8)]);
		await flush();

		p.clear();
		expect(p.has(9)).toBe(false);

		p.onVisibleChangesetsChanged([cs(7)]);
		await flush();
		expect(p.has(7)).toBe(true);

		gate.resolve();
		await flush();
		const ids = warm.mock.calls.map(c => c[0]);
		expect(ids).toEqual([10, 7]);
	});

	it('invalidate(id) drops a queued entry', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation((id: number) => {
			return id === 10 ? gate.promise : Promise.resolve();
		});
		const p = new ChangesetPrewarmer(warm, { concurrency: 1 });

		p.onVisibleChangesetsChanged([cs(10), cs(9)]);
		await flush();

		p.invalidate(9);
		expect(p.has(9)).toBe(false);

		gate.resolve();
		await flush();
		expect(warm.mock.calls.map(c => c[0])).toEqual([10]);
	});

	it('survives a warm() rejection and keeps processing', async () => {
		const warm = vi.fn().mockImplementation((id: number) => {
			return id === 10 ? Promise.reject(new Error('boom')) : Promise.resolve();
		});
		const p = new ChangesetPrewarmer(warm, { concurrency: 1 });

		p.onVisibleChangesetsChanged([cs(10), cs(9)]);
		await flush();

		expect(warm).toHaveBeenCalledTimes(2);
	});

	it('dispose() drops queued work and ignores further windows', async () => {
		const gate = defer();
		const warm = vi.fn().mockImplementation(() => gate.promise);
		const p = new ChangesetPrewarmer(warm, { concurrency: 1 });

		p.onVisibleChangesetsChanged([cs(10), cs(9)]);
		await flush();

		p.dispose();
		expect(p.has(9)).toBe(false);

		p.onVisibleChangesetsChanged([cs(8)]);
		await flush();
		expect(p.has(8)).toBe(false);

		gate.resolve();
	});
});
