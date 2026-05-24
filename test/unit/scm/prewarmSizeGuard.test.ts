import { describe, it, expect, vi, beforeEach } from 'vitest';
import { shouldPrewarm } from '../../../src/scm/prewarmSizeGuard';

const statMock = vi.fn();

vi.mock('fs/promises', () => ({
	stat: (...args: unknown[]) => statMock(...args),
}));

describe('shouldPrewarm', () => {
	beforeEach(() => {
		statMock.mockReset();
	});

	it('returns true when the file is under the size cap', async () => {
		statMock.mockResolvedValueOnce({ size: 500 });
		const ok = await shouldPrewarm({ workspaceRoot: '/ws', relPath: 'a.ts', maxBytes: 1024 });
		expect(ok).toBe(true);
	});

	it('returns true when the file is exactly at the size cap', async () => {
		statMock.mockResolvedValueOnce({ size: 1024 });
		const ok = await shouldPrewarm({ workspaceRoot: '/ws', relPath: 'a.ts', maxBytes: 1024 });
		expect(ok).toBe(true);
	});

	it('returns false when the file is over the size cap', async () => {
		statMock.mockResolvedValueOnce({ size: 2048 });
		const ok = await shouldPrewarm({ workspaceRoot: '/ws', relPath: 'big.unity', maxBytes: 1024 });
		expect(ok).toBe(false);
	});

	it('returns false when stat() throws (missing file)', async () => {
		statMock.mockRejectedValueOnce(new Error('ENOENT'));
		const ok = await shouldPrewarm({ workspaceRoot: '/ws', relPath: 'gone.ts', maxBytes: 1024 });
		expect(ok).toBe(false);
	});

	it('disables the guard when maxBytes is 0', async () => {
		const ok = await shouldPrewarm({ workspaceRoot: '/ws', relPath: 'any.ts', maxBytes: 0 });
		expect(ok).toBe(true);
		expect(statMock).not.toHaveBeenCalled();
	});

	it('disables the guard when maxBytes is negative', async () => {
		const ok = await shouldPrewarm({ workspaceRoot: '/ws', relPath: 'any.ts', maxBytes: -1 });
		expect(ok).toBe(true);
		expect(statMock).not.toHaveBeenCalled();
	});

	it('passes an absolute path through unchanged', async () => {
		statMock.mockResolvedValueOnce({ size: 100 });
		await shouldPrewarm({ workspaceRoot: '/ws', relPath: '/abs/a.ts', maxBytes: 1024 });
		expect(statMock).toHaveBeenCalledWith('/abs/a.ts');
	});

	it('joins a relative path against the workspace root', async () => {
		statMock.mockResolvedValueOnce({ size: 100 });
		await shouldPrewarm({ workspaceRoot: '/ws', relPath: 'src/a.ts', maxBytes: 1024 });
		// path.join may use OS-specific separator; assert by suffix.
		const arg = statMock.mock.calls[0][0] as string;
		expect(arg.endsWith('a.ts')).toBe(true);
		expect(arg.includes('ws')).toBe(true);
	});
});
