/**
 * Tests for the C3 conflict-surface backend methods (F6 + F9):
 *   - CliBackend.getMergeContributors
 *   - CliBackend.abortMerge
 *   - CliBackend.getStatus({ includeRecentMerge: true })
 *
 * Mocks `_execCm` for cm.exe and uses a real tempdir for the .plastic/bpscm
 * file store. The store is the source of truth for these methods, so we
 * write a record by hand instead of mocking the store module — that lets
 * each test set up exactly the merge state it needs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../../../src/core/cmCli', () => ({
	execCm: vi.fn(),
	execCmToFile: vi.fn(),
	execCmWithContext: vi.fn(),
	execCmToFileWithContext: vi.fn(),
	getCmWorkspaceRoot: vi.fn(() => undefined),
	probeCmBinary: vi.fn(async () => '/fake/cm'),
}));

import { CliBackend } from '../../../src/core/backendCli';
import { execCmWithContext } from '../../../src/core/cmCli';
import { createPlasticContext } from '../../../src/core/context';
import { writePendingMerge, PENDING_MERGE_REL_PATH } from '../../../src/core/pendingMergeStore';

const mockExecCm = vi.mocked(execCmWithContext);

describe('C3 conflict surface — backend methods', () => {
	let workspaceRoot: string;
	let backend: CliBackend;

	beforeEach(() => {
		vi.clearAllMocks();
		workspaceRoot = mkdtempSync(join(tmpdir(), 'bpscm-conflict-'));
		const ctx = createPlasticContext({ workspaceRoot, cmPath: '/fake/cm' });
		backend = new CliBackend(ctx);
	});

	afterEach(() => {
		rmSync(workspaceRoot, { recursive: true, force: true });
	});

	describe('getPendingMerge', () => {
		it('returns undefined when no record exists', async () => {
			const result = await backend.getPendingMerge();
			expect(result).toBeUndefined();
		});

		it('returns the persisted record when present', async () => {
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/main/feat',
				targetBranch: 'br:/main',
				strategy: 'keepSource',
				changesetId: 100,
				conflicts: [],
				autoResolved: [],
				mergedPaths: ['/foo.cs'],
			});
			const result = await backend.getPendingMerge();
			expect(result?.sourceBranch).toBe('br:/main/feat');
			expect(result?.changesetId).toBe(100);
		});
	});

	describe('getMergeContributors', () => {
		it('throws when no pending merge exists', async () => {
			await expect(backend.getMergeContributors('/foo.cs')).rejects.toThrow(/No pending merge/);
		});

		it('returns structured contributor info for a tracked auto-resolved conflict', async () => {
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/x', targetBranch: 'br:/y',
				strategy: 'keepSource', changesetId: 50,
				conflicts: [],
				autoResolved: [{
					path: '/path/foo.cs', conflictIndex: 3,
					srcRevSpec: 'cs:20', dstRevSpec: 'cs:30', baseRevSpec: 'cs:10',
					resolution: 'source',
				}],
				mergedPaths: ['/path/foo.cs'],
			});

			const result = await backend.getMergeContributors('/path/foo.cs');
			expect(result.path).toBe('/path/foo.cs');
			expect(result.srcRevSpec).toBe('cs:20');
			expect(result.dstRevSpec).toBe('cs:30');
			expect(result.baseRevSpec).toBe('cs:10');
			expect(result.resolution).toBe('source');
			expect(result.pending).toBe(false);  // auto-resolved entries are no longer pending
		});

		it('marks pending=true for unresolved conflicts', async () => {
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/x', targetBranch: 'br:/y',
				strategy: 'manual', changesetId: 0,
				conflicts: [{
					path: '/a.cs', conflictIndex: 1,
					srcRevSpec: 'cs:5', dstRevSpec: 'cs:6',
					resolution: 'unresolved',
				}],
				autoResolved: [],
				mergedPaths: ['/a.cs'],
			});
			const result = await backend.getMergeContributors('/a.cs');
			expect(result.pending).toBe(true);
		});

		it('matches via case-insensitive path suffix', async () => {
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/x', targetBranch: 'br:/y',
				strategy: 'keepSource', changesetId: 50,
				conflicts: [],
				autoResolved: [{
					path: '/Path/Foo.cs', conflictIndex: 1,
					srcRevSpec: 'cs:1', dstRevSpec: 'cs:2',
					resolution: 'source',
				}],
				mergedPaths: ['/Path/Foo.cs'],
			});
			// Caller passes a different casing + path form — still finds the conflict.
			const result = await backend.getMergeContributors('path/foo.cs');
			expect(result.path).toBe('/Path/Foo.cs');
		});

		it('throws when the path is not tracked', async () => {
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/x', targetBranch: 'br:/y',
				strategy: 'keepSource', changesetId: 1,
				conflicts: [], autoResolved: [], mergedPaths: [],
			});
			await expect(backend.getMergeContributors('/missing.cs')).rejects.toThrow(/No conflict tracked/);
		});
	});

	describe('abortMerge', () => {
		it('throws when no pending merge exists', async () => {
			await expect(backend.abortMerge()).rejects.toThrow(/No pending merge to abort/);
		});

		it('runs a subtractive merge for a committed merge (changesetId > 0)', async () => {
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/main/feat', targetBranch: 'br:/main',
				strategy: 'keepSource', changesetId: 100,
				conflicts: [],
				autoResolved: [{
					path: '/foo.cs', conflictIndex: 1,
					srcRevSpec: 'cs:20', dstRevSpec: 'cs:30',
					resolution: 'source',
				}],
				mergedPaths: ['/foo.cs'],
			});
			mockExecCm.mockResolvedValue({
				stdout: 'CHANGESET|cs:101@/main@repo@srv\\n',
				stderr: '', exitCode: 0,
			});

			const result = await backend.abortMerge();
			expect(result.revertedChangesetId).toBe(100);
			expect(result.revertingChangesetId).toBe(101);
			expect(result.mergedPathsRestored).toEqual(['/foo.cs']);

			// Subtractive merge command shape
			const argv = mockExecCm.mock.calls[0]![1];
			expect(argv).toContain('merge');
			expect(argv).toContain('cs:100');
			expect(argv).toContain('--subtractive');
			expect(argv).toContain('--merge');

			// And the pending record was cleared
			expect(existsSync(join(workspaceRoot, PENDING_MERGE_REL_PATH))).toBe(false);
		});

		it('reverts workspace files via undocheckout when changesetId is 0', async () => {
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/a', targetBranch: 'br:/b',
				strategy: 'manual', changesetId: 0,
				conflicts: [], autoResolved: [],
				mergedPaths: ['/foo.cs', '/bar.cs'],
			});
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			const result = await backend.abortMerge();
			expect(result.revertedChangesetId).toBe(0);
			expect(result.revertingChangesetId).toBe(0);
			expect(result.mergedPathsRestored).toEqual(['/foo.cs', '/bar.cs']);

			// Two undocheckout calls (one per merged path)
			const undoCalls = mockExecCm.mock.calls.filter(c => (c[1] as string[])[0] === 'undocheckout');
			expect(undoCalls).toHaveLength(2);

			expect(existsSync(join(workspaceRoot, PENDING_MERGE_REL_PATH))).toBe(false);
		});
	});

	describe('getStatus with includeRecentMerge (F6 fix)', () => {
		it('adds synthetic mergedClean entries for mergedPaths not in cm status', async () => {
			// Persist a record where mergedPaths includes /silently-merged.cs
			// — but cm status will NOT report this file (the F6 invisible case).
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/x', targetBranch: 'br:/y',
				strategy: 'keepSource', changesetId: 10,
				conflicts: [],
				autoResolved: [],
				mergedPaths: ['/silently-merged.cs'],
			});

			// cm status returns no changes.
			mockExecCm.mockResolvedValue({
				stdout: 'STATUS 10 testEnviroment local\n',
				stderr: '', exitCode: 0,
			});

			const result = await backend.getStatus(true, { includeRecentMerge: true });
			// The synthetic entry must appear.
			const synthetic = result.changes.find(c => c.path.endsWith('silently-merged.cs'));
			expect(synthetic).toBeDefined();
			expect(synthetic!.mergeOrigin).toBe('mergedClean');
		});

		it('tags existing cm-status entries that match autoResolved paths', async () => {
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/x', targetBranch: 'br:/y',
				strategy: 'keepSource', changesetId: 10,
				conflicts: [],
				autoResolved: [{
					path: '/anchor.txt', conflictIndex: 1,
					srcRevSpec: 'cs:5', dstRevSpec: 'cs:6',
					resolution: 'source',
				}],
				mergedPaths: ['/anchor.txt'],
			});

			// cm status DOES report anchor.txt as changed.
			mockExecCm.mockResolvedValue({
				stdout: 'STATUS 10 testEnviroment local\nCH anchor.txt False NO_MERGES\n',
				stderr: '', exitCode: 0,
			});

			const result = await backend.getStatus(true, { includeRecentMerge: true });
			const anchorEntry = result.changes.find(c => c.path.includes('anchor.txt'));
			expect(anchorEntry).toBeDefined();
			expect(anchorEntry!.mergeOrigin).toBe('mergedAutoResolved');
		});

		it('is a no-op when no pending merge record exists', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'STATUS 10 testEnviroment local\n',
				stderr: '', exitCode: 0,
			});
			const result = await backend.getStatus(true, { includeRecentMerge: true });
			expect(result.changes).toHaveLength(0);
		});

		it('is a no-op when includeRecentMerge is not set even with record present', async () => {
			await writePendingMerge(workspaceRoot, {
				sourceBranch: 'br:/x', targetBranch: 'br:/y',
				strategy: 'keepSource', changesetId: 10,
				conflicts: [], autoResolved: [],
				mergedPaths: ['/silently-merged.cs'],
			});
			mockExecCm.mockResolvedValue({
				stdout: 'STATUS 10 testEnviroment local\n',
				stderr: '', exitCode: 0,
			});

			const result = await backend.getStatus(true /* no options */);
			expect(result.changes).toHaveLength(0);
			// No synthetic entry without the opt-in flag.
			expect(result.changes.find(c => c.mergeOrigin)).toBeUndefined();
		});
	});
});
