/**
 * Tests for CliBackend.clearUncommittedMerge — D2 / F18 (0.7.0).
 *
 * Covers the four exit paths: idempotent no-op when nothing's pending,
 * preview without confirm_bulk, full clear when both the record and
 * untracked fromMerge files are present, and the unco failure path.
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
import { execCm } from '../../../src/core/cmCli';
import { readPendingMerge, clearPendingMerge } from '../../../src/core/pendingMergeStore';

const mockExecCm = vi.mocked(execCm);
const mockReadPendingMerge = vi.mocked(readPendingMerge);
const mockClearPendingMerge = vi.mocked(clearPendingMerge);

const RECORD = {
	version: 1 as const,
	timestamp: '2026-05-22T12:00:00Z',
	sourceBranch: '/main/development',
	targetBranch: '/main/development/task 897',
	strategy: 'keepSource' as const,
	changesetId: 0,  // uncommitted (workspace-merge mode)
	conflicts: [],
	autoResolved: [],
	mergedPaths: ['/Assets/Foo.cs', '/Assets/Bar.cs'],
};

describe('CliBackend.clearUncommittedMerge', () => {
	let backend: CliBackend;

	beforeEach(() => {
		vi.clearAllMocks();
		backend = new CliBackend();
	});

	it('is idempotent — no-op when neither record nor untracked merge files exist', async () => {
		mockReadPendingMerge.mockResolvedValue(undefined);
		// cm status returns no fromMerge paths.
		mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

		const result = await backend.clearUncommittedMerge();
		expect(result.cleared).toBe(false);
		expect(result.previewOnly).toBe(false);
		expect(result.revertedCount).toBe(0);
		expect(result.hadRecord).toBe(false);
		expect(result.hadUntrackedMergeFiles).toBe(false);
		expect(result.note).toMatch(/already clean/i);
		// Must NOT have invoked cm unco.
		expect(mockExecCm.mock.calls.find((c) => c[0][0] === 'unco')).toBeUndefined();
	});

	it('returns a preview (no destructive action) without confirm_bulk', async () => {
		mockReadPendingMerge.mockResolvedValue(RECORD);
		mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

		const result = await backend.clearUncommittedMerge();
		expect(result.previewOnly).toBe(true);
		expect(result.cleared).toBe(false);
		expect(result.revertedCount).toBe(2);
		expect(result.samplePaths).toContain('/Assets/Foo.cs');
		expect(result.hadRecord).toBe(true);
		expect(result.note).toMatch(/confirm_bulk=true/);
		// Preview path: cm status was called (for fromMerge detection), but
		// cm unco was NOT.
		expect(mockExecCm.mock.calls.find((c) => c[0][0] === 'unco')).toBeUndefined();
		expect(mockClearPendingMerge).not.toHaveBeenCalled();
	});

	it('runs cm unco . -a --dependencies and clears the record when confirm_bulk=true', async () => {
		mockReadPendingMerge.mockResolvedValue(RECORD);
		mockExecCm.mockImplementation(async (argv: string[]) => {
			if (argv[0] === 'status') {
				return { stdout: '', stderr: '', exitCode: 0 };
			}
			if (argv[0] === 'unco') {
				// cm unco's machine-readable output lists one entry per reverted item.
				return { stdout: '/Assets/Foo.cs\n/Assets/Bar.cs\n', stderr: '', exitCode: 0 };
			}
			return { stdout: '', stderr: '', exitCode: 0 };
		});

		const result = await backend.clearUncommittedMerge({ confirm_bulk: true });
		expect(result.cleared).toBe(true);
		expect(result.previewOnly).toBe(false);
		expect(result.revertedCount).toBe(2);
		expect(result.hadRecord).toBe(true);

		// F19 verification: --dependencies MUST be passed; bare cm unco -a
		// partial-fails on moved-file pairs.
		const uncoCall = mockExecCm.mock.calls.find((c) => c[0][0] === 'unco');
		expect(uncoCall, 'expected one cm unco call').toBeDefined();
		expect(uncoCall![0]).toContain('--dependencies');
		expect(uncoCall![0]).toContain('-a');
		expect(uncoCall![0]).toContain('.');
		expect(uncoCall![0]).toContain('--machinereadable');

		// Tracking record must have been cleared.
		expect(mockClearPendingMerge).toHaveBeenCalledWith('/fake/ws');
	});

	it('throws when cm unco itself fails', async () => {
		mockReadPendingMerge.mockResolvedValue(RECORD);
		mockExecCm.mockImplementation(async (argv: string[]) => {
			if (argv[0] === 'status') {
				return { stdout: '', stderr: '', exitCode: 0 };
			}
			if (argv[0] === 'unco') {
				return { stdout: '', stderr: 'unco: dependency tree resolution failed', exitCode: 1 };
			}
			return { stdout: '', stderr: '', exitCode: 0 };
		});

		await expect(backend.clearUncommittedMerge({ confirm_bulk: true })).rejects.toThrow(/dependency tree/);
		// Tracking record must NOT have been cleared on failure.
		expect(mockClearPendingMerge).not.toHaveBeenCalled();
	});

	it('detects untracked merge files via cm status fromMerge markers (no record)', async () => {
		// F14 + F18 combined: workspace has merge state but no
		// .plastic/bpscm/last-merge.json (e.g. v0.4 orphan). cm status fields
		// produced by the F3 parser carry fromMerge=true on each touched file.
		mockReadPendingMerge.mockResolvedValue(undefined);
		mockExecCm.mockImplementation(async (argv: string[]) => {
			if (argv[0] === 'status') {
				return {
					stdout: [
						'STATUS cs:40 rep:DAPrototype org@cloud',
						'CH /Assets/Untracked.cs True Merge from 1340',
					].join('\n'),
					stderr: '',
					exitCode: 0,
				};
			}
			return { stdout: '', stderr: '', exitCode: 0 };
		});

		const result = await backend.clearUncommittedMerge();
		expect(result.previewOnly).toBe(true);
		expect(result.hadRecord).toBe(false);
		expect(result.hadUntrackedMergeFiles).toBe(true);
		expect(result.revertedCount).toBe(1);
		expect(result.samplePaths[0]).toContain('Untracked');
	});
});
