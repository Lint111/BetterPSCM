import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WorkcopyDiffCache } from '../../../src/scm/workcopyDiffCache';
import type { WorkcopyDiff } from '../../../src/core/types';

const statMock = vi.fn();

vi.mock('fs/promises', () => ({
	stat: (...args: unknown[]) => statMock(...args),
}));

function makeDiff(path: string, overrides: Partial<WorkcopyDiff> = {}): WorkcopyDiff {
	return {
		path,
		against: 'base',
		unchanged: false,
		isBinary: false,
		diff: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
		workcopyBytes: 12,
		comparisonBytes: 10,
		...overrides,
	};
}

function mockStat(mtimeMs: number, size: number): void {
	statMock.mockResolvedValueOnce({ mtimeMs, size });
}

describe('WorkcopyDiffCache', () => {
	beforeEach(() => {
		statMock.mockReset();
	});

	it('round-trips a cached entry when mtime and size still match', async () => {
		const cache = new WorkcopyDiffCache('/ws');
		const diff = makeDiff('src/a.ts');

		mockStat(1000, 12); // for set()
		await cache.set('src/a.ts', diff);

		mockStat(1000, 12); // for get()
		const got = await cache.get('src/a.ts');
		expect(got).toEqual(diff);
	});

	it('returns undefined for a missing key without statting', async () => {
		const cache = new WorkcopyDiffCache('/ws');
		const got = await cache.get('does/not/exist.ts');
		expect(got).toBeUndefined();
		expect(statMock).not.toHaveBeenCalled();
	});

	it('auto-invalidates when mtime changes', async () => {
		const cache = new WorkcopyDiffCache('/ws');
		mockStat(1000, 50);
		await cache.set('a.ts', makeDiff('a.ts'));

		mockStat(2000, 50); // newer mtime
		const got = await cache.get('a.ts');
		expect(got).toBeUndefined();
		expect(cache.has('a.ts')).toBe(false);
	});

	it('auto-invalidates when size changes', async () => {
		const cache = new WorkcopyDiffCache('/ws');
		mockStat(1000, 50);
		await cache.set('a.ts', makeDiff('a.ts'));

		mockStat(1000, 75); // same mtime but resized — race window after fast edit
		const got = await cache.get('a.ts');
		expect(got).toBeUndefined();
		expect(cache.has('a.ts')).toBe(false);
	});

	it('auto-invalidates when the file vanishes', async () => {
		const cache = new WorkcopyDiffCache('/ws');
		mockStat(1000, 50);
		await cache.set('a.ts', makeDiff('a.ts'));

		statMock.mockRejectedValueOnce(new Error('ENOENT'));
		const got = await cache.get('a.ts');
		expect(got).toBeUndefined();
		expect(cache.has('a.ts')).toBe(false);
	});

	it('skips set() when the file cannot be statted', async () => {
		const cache = new WorkcopyDiffCache('/ws');
		statMock.mockRejectedValueOnce(new Error('ENOENT'));
		await cache.set('phantom.ts', makeDiff('phantom.ts'));
		expect(cache.has('phantom.ts')).toBe(false);
	});

	it('invalidate(path) drops the entry', async () => {
		const cache = new WorkcopyDiffCache('/ws');
		mockStat(1000, 12);
		await cache.set('a.ts', makeDiff('a.ts'));

		expect(cache.invalidate('a.ts')).toBe(true);
		expect(cache.has('a.ts')).toBe(false);
		expect(cache.invalidate('a.ts')).toBe(false);
	});

	it('clear() drops every entry', async () => {
		const cache = new WorkcopyDiffCache('/ws');
		mockStat(1000, 12);
		await cache.set('a.ts', makeDiff('a.ts'));
		mockStat(1000, 20);
		await cache.set('b.ts', makeDiff('b.ts'));

		cache.clear();
		expect(cache.size).toBe(0);
	});

	it('LRU evicts the oldest entry when maxSize is exceeded', async () => {
		const cache = new WorkcopyDiffCache('/ws', { maxSize: 2 });
		mockStat(1000, 1);
		await cache.set('a.ts', makeDiff('a.ts'));
		mockStat(1000, 2);
		await cache.set('b.ts', makeDiff('b.ts'));
		mockStat(1000, 3);
		await cache.set('c.ts', makeDiff('c.ts')); // evicts 'a'

		expect(cache.has('a.ts')).toBe(false);
		expect(cache.has('b.ts')).toBe(true);
		expect(cache.has('c.ts')).toBe(true);
	});

	it('caches binary and unchanged results', async () => {
		const cache = new WorkcopyDiffCache('/ws');

		mockStat(1000, 100);
		await cache.set('img.png', makeDiff('img.png', { isBinary: true, diff: '' }));
		mockStat(1000, 100);
		const binary = await cache.get('img.png');
		expect(binary?.isBinary).toBe(true);

		mockStat(2000, 50);
		await cache.set('same.ts', makeDiff('same.ts', { unchanged: true, diff: '' }));
		mockStat(2000, 50);
		const unchanged = await cache.get('same.ts');
		expect(unchanged?.unchanged).toBe(true);
	});

	it('strips workspace root from absolute paths so both forms hit the same key', async () => {
		const cache = new WorkcopyDiffCache('/ws/root');
		mockStat(1000, 5);
		await cache.set('/ws/root/src/a.ts', makeDiff('src/a.ts'));

		mockStat(1000, 5);
		const viaRelative = await cache.get('src/a.ts');
		expect(viaRelative).toBeDefined();
	});

	it('normalizes backslash path separators to forward slashes', async () => {
		const cache = new WorkcopyDiffCache('/ws');
		mockStat(1000, 7);
		await cache.set('src\\a.ts', makeDiff('src/a.ts'));

		mockStat(1000, 7);
		const got = await cache.get('src/a.ts');
		expect(got).toBeDefined();
	});

	it('setWorkspaceRoot clears the cache when the root changes', async () => {
		const cache = new WorkcopyDiffCache('/ws/a');
		mockStat(1000, 7);
		await cache.set('a.ts', makeDiff('a.ts'));

		cache.setWorkspaceRoot('/ws/b');
		expect(cache.size).toBe(0);
	});

	it('setWorkspaceRoot is a no-op when the root is unchanged', async () => {
		const cache = new WorkcopyDiffCache('/ws/a');
		mockStat(1000, 7);
		await cache.set('a.ts', makeDiff('a.ts'));

		cache.setWorkspaceRoot('/ws/a');
		expect(cache.size).toBe(1);
	});
});
