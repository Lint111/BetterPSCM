import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/core/workspace', () => ({
	listBranches: vi.fn(),
	getCurrentBranch: vi.fn(),
}));

vi.mock('../../../src/util/logger', () => ({
	logError: vi.fn(),
}));

import { BranchesTreeProvider } from '../../../src/views/branchesTreeProvider';
import { listBranches, getCurrentBranch } from '../../../src/core/workspace';
import type { BranchInfo } from '../../../src/core/types';

const mockListBranches = vi.mocked(listBranches);
const mockGetCurrentBranch = vi.mocked(getCurrentBranch);

describe('BranchesTreeProvider', () => {
	let provider: BranchesTreeProvider;

	beforeEach(() => {
		vi.clearAllMocks();
		provider = new BranchesTreeProvider();
	});

	it('returns branch items as children', async () => {
		mockListBranches.mockResolvedValue([
			{ id: 1, name: '/main', owner: 'user', date: '2026-01-01', isMain: true },
			{ id: 2, name: '/main/feature', owner: 'dev', date: '2026-03-01', isMain: false },
		]);
		mockGetCurrentBranch.mockResolvedValue('/main');

		const children = await provider.getChildren();
		expect(children).toHaveLength(2);
	});

	it('sorts current branch first', async () => {
		mockListBranches.mockResolvedValue([
			{ id: 2, name: '/main/feature', owner: 'dev', date: '2026-03-01', isMain: false },
			{ id: 1, name: '/main', owner: 'user', date: '2026-01-01', isMain: true },
		]);
		mockGetCurrentBranch.mockResolvedValue('/main');

		const children = await provider.getChildren();
		expect(children![0].branch.name).toBe('/main');
	});

	// P12 (0.5.3): description switched to "${relativeDate} · ${owner} · current".
	// The absolute date moves to the tooltip; the description shows a relative
	// label ("4 months ago" etc.) backed by formatRelativeDate.
	it('marks current branch with relative-date + owner + "current" suffix', async () => {
		mockListBranches.mockResolvedValue([
			{ id: 1, name: '/main', owner: 'user', date: '2026-01-01', isMain: true },
		]);
		mockGetCurrentBranch.mockResolvedValue('/main');

		const children = await provider.getChildren();
		const item = provider.getTreeItem(children![0]);
		expect(item.description).toContain('current');
		expect(item.description).toContain('user');
		// Tooltip still has the absolute date for disambiguation.
		expect(item.tooltip).toContain('2026-01-01');
	});

	it('returns empty array on error', async () => {
		mockListBranches.mockRejectedValue(new Error('fail'));
		mockGetCurrentBranch.mockResolvedValue(undefined);

		const children = await provider.getChildren();
		expect(children).toEqual([]);
	});

	it('fires onDidChangeTreeData on refresh', () => {
		const listener = vi.fn();
		provider.onDidChangeTreeData(listener);
		provider.refresh();
		expect(listener).toHaveBeenCalled();
	});
});
