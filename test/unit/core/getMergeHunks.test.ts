/**
 * Tests for CliBackend.getMergeHunks — D4 / F17 (0.7.0).
 *
 * Verifies the read path: hunks persisted into .plastic/bpscm/last-merge.json
 * during executeMerge are surfaced via getMergeHunks(path) with case-
 * insensitive suffix matching identical to getMergeContributors.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/core/cmCli', () => ({
	execCm: vi.fn(),
	execCmToFile: vi.fn(),
	execCmStreaming: vi.fn(),
	execCmStreamingWithContext: vi.fn(),
	execCmWithContext: vi.fn(),
	execCmToFileWithContext: vi.fn(),
	getCmWorkspaceRoot: vi.fn(() => '/fake/ws'),
}));

vi.mock('../../../src/core/pendingMergeStore', () => ({
	readPendingMerge: vi.fn(),
	writePendingMerge: vi.fn(),
	clearPendingMerge: vi.fn(),
	updatePendingConflictResolution: vi.fn(),
}));

vi.mock('../../../src/util/plasticDetector', () => ({
	hasPlasticWorkspace: vi.fn(() => false),
	detectWorkspace: vi.fn(),
}));

import { CliBackend } from '../../../src/core/backendCli';
import { readPendingMerge } from '../../../src/core/pendingMergeStore';

const mockReadPendingMerge = vi.mocked(readPendingMerge);

const HUNKS = [
	{ lineStart: 100, lineEnd: 115, source: 'src' as const },
	{ lineStart: 200, lineEnd: 205, source: 'dst' as const },
];

const RECORD = {
	version: 1 as const,
	timestamp: '2026-05-22T12:00:00Z',
	sourceBranch: '/main/development',
	targetBranch: '/main/development/task 897',
	strategy: 'threeWayAuto' as const,
	changesetId: 1349,
	conflicts: [],
	autoResolved: [{
		path: '/Assets/Scripts/UCC.cs',
		conflictIndex: 0,
		srcRevSpec: 'cs:1338',
		dstRevSpec: 'cs:1256',
		baseRevSpec: 'cs:1200',
		resolution: 'threeWay' as const,
	}],
	mergedPaths: ['/Assets/Scripts/UCC.cs'],
	mergeHunksByPath: {
		'/Assets/Scripts/UCC.cs': HUNKS,
	},
};

describe('CliBackend.getMergeHunks', () => {
	let backend: CliBackend;

	beforeEach(() => {
		vi.clearAllMocks();
		backend = new CliBackend();
	});

	it('returns the hunks for an exact-match path', async () => {
		mockReadPendingMerge.mockResolvedValue(RECORD);
		const hunks = await backend.getMergeHunks('/Assets/Scripts/UCC.cs');
		expect(hunks).toEqual(HUNKS);
	});

	it('matches workspace-relative paths via suffix logic', async () => {
		mockReadPendingMerge.mockResolvedValue(RECORD);
		const hunks = await backend.getMergeHunks('Assets/Scripts/UCC.cs');
		expect(hunks).toEqual(HUNKS);
	});

	it('matches case-insensitively', async () => {
		mockReadPendingMerge.mockResolvedValue(RECORD);
		const hunks = await backend.getMergeHunks('assets/scripts/ucc.cs');
		expect(hunks).toEqual(HUNKS);
	});

	it('returns [] when path is tracked but no hunks were persisted (older cm)', async () => {
		const recordNoHunks = { ...RECORD };
		delete (recordNoHunks as { mergeHunksByPath?: unknown }).mergeHunksByPath;
		mockReadPendingMerge.mockResolvedValue(recordNoHunks);

		const hunks = await backend.getMergeHunks('/Assets/Scripts/UCC.cs');
		expect(hunks).toEqual([]);
	});

	it('returns [] when the file has an entry in the record but no hunks for THAT path', async () => {
		const recordOtherHunks = {
			...RECORD,
			mergeHunksByPath: { '/Assets/Other.cs': HUNKS },
		};
		mockReadPendingMerge.mockResolvedValue(recordOtherHunks);

		const hunks = await backend.getMergeHunks('/Assets/Scripts/UCC.cs');
		expect(hunks).toEqual([]);
	});

	it('throws when no pending merge record exists', async () => {
		mockReadPendingMerge.mockResolvedValue(undefined);
		await expect(backend.getMergeHunks('/foo.cs')).rejects.toThrow(/No pending merge record/);
	});

	it('throws when the path is not tracked in the merge', async () => {
		mockReadPendingMerge.mockResolvedValue(RECORD);
		await expect(backend.getMergeHunks('/Assets/UnknownFile.cs'))
			.rejects.toThrow(/No conflict tracked/);
	});
});
