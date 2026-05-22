import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/util/logger', () => ({
	log: vi.fn(),
	logError: vi.fn(),
}));

const getPendingMergeStatus = vi.fn();
vi.mock('../../../src/core/backend', () => ({
	getBackend: () => ({ getPendingMergeStatus }),
}));

import { PendingMergeTreeProvider } from '../../../src/views/pendingMergeTreeProvider';

const RECORD = {
	version: 1,
	timestamp: '2026-05-22T12:00:00Z',
	sourceBranch: '/main/feature',
	targetBranch: '/main',
	strategy: 'threeWayAuto' as const,
	changesetId: 42,
	conflicts: [
		{
			path: 'Assets/Scripts/Foo.cs',
			conflictIndex: 0,
			srcRevSpec: 'cs:41',
			dstRevSpec: 'cs:40',
			baseRevSpec: 'cs:35',
			resolution: 'unresolved' as const,
		},
	],
	autoResolved: [
		{
			path: 'Assets/Scripts/Bar.cs',
			conflictIndex: 1,
			srcRevSpec: 'cs:41',
			dstRevSpec: 'cs:40',
			resolution: 'destination' as const,
		},
	],
	mergedPaths: ['Assets/Scripts/Foo.cs', 'Assets/Scripts/Bar.cs'],
};

describe('PendingMergeTreeProvider', () => {
	let provider: PendingMergeTreeProvider;

	beforeEach(() => {
		vi.clearAllMocks();
		provider = new PendingMergeTreeProvider();
	});

	it('returns one row per conflict + auto-resolved entry when a record exists', async () => {
		getPendingMergeStatus.mockResolvedValue({ record: RECORD });
		const children = await provider.getChildren();
		expect(children).toHaveLength(2);
		expect(children[0]).toMatchObject({ path: 'Assets/Scripts/Foo.cs', kind: 'conflict', unresolved: true });
		expect(children[1]).toMatchObject({ path: 'Assets/Scripts/Bar.cs', kind: 'autoResolved', unresolved: false });
	});

	it('renders untracked merge files when no record exists', async () => {
		getPendingMergeStatus.mockResolvedValue({
			record: undefined,
			untrackedMergeFiles: ['Assets/Scenes/A.unity', 'Assets/Scenes/B.unity'],
		});
		const children = await provider.getChildren();
		expect(children).toHaveLength(2);
		expect(children.every((c) => c.kind === 'untracked')).toBe(true);
	});

	it('returns an empty list when there is no record AND no untracked files', async () => {
		getPendingMergeStatus.mockResolvedValue({});
		const children = await provider.getChildren();
		expect(children).toEqual([]);
	});

	it('returns an empty list and swallows backend errors', async () => {
		getPendingMergeStatus.mockRejectedValue(new Error('backend down'));
		const children = await provider.getChildren();
		expect(children).toEqual([]);
	});

	it('conflict row TreeItem shows revspecs in description', async () => {
		getPendingMergeStatus.mockResolvedValue({ record: RECORD });
		const children = await provider.getChildren();
		const item = provider.getTreeItem(children[0]);
		expect(item.description).toContain('cs:41');
		expect(item.description).toContain('cs:40');
		expect(item.contextValue).toBe('pendingMerge.conflict');
	});

	it('auto-resolved row TreeItem describes the resolution direction', async () => {
		getPendingMergeStatus.mockResolvedValue({ record: RECORD });
		const children = await provider.getChildren();
		const item = provider.getTreeItem(children[1]);
		expect(item.description).toContain('destination');
		expect(item.contextValue).toBe('pendingMerge.autoResolved');
	});

	it('exposes the last-fetched status to commands', async () => {
		getPendingMergeStatus.mockResolvedValue({ record: RECORD });
		await provider.getChildren();
		const last = provider.getLastStatus();
		expect(last?.record?.changesetId).toBe(42);
	});

	it('fires onDidChangeTreeData on refresh', () => {
		const listener = vi.fn();
		provider.onDidChangeTreeData(listener);
		provider.refresh();
		expect(listener).toHaveBeenCalled();
	});
});
