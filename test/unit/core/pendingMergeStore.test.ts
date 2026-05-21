/**
 * Tests for the C3 pending-merge store. Pure file-system I/O — no cm spawn,
 * no mocks beyond the temp workspace. Locks the on-disk shape contract that
 * the F6 augmentation and F9 conflict-resolution tools depend on.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
	writePendingMerge,
	readPendingMerge,
	clearPendingMerge,
	updatePendingConflictResolution,
	PENDING_MERGE_REL_PATH,
} from '../../../src/core/pendingMergeStore';

describe('pendingMergeStore', () => {
	let workspaceRoot: string;

	beforeEach(() => {
		workspaceRoot = mkdtempSync(join(tmpdir(), 'bpscm-pendingmerge-'));
	});

	afterEach(() => {
		rmSync(workspaceRoot, { recursive: true, force: true });
	});

	it('write creates the .plastic/bpscm/last-merge.json file with the canonical shape', async () => {
		const ok = await writePendingMerge(workspaceRoot, {
			sourceBranch: 'br:/main/feat',
			targetBranch: 'br:/main',
			strategy: 'keepSource',
			changesetId: 42,
			conflicts: [],
			autoResolved: [{
				path: '/foo.cs', conflictIndex: 1,
				srcRevSpec: 'cs:20', dstRevSpec: 'cs:30', baseRevSpec: 'cs:10',
				resolution: 'source',
			}],
			mergedPaths: ['/foo.cs', '/bar.cs'],
		});
		expect(ok).toBe(true);

		const file = join(workspaceRoot, PENDING_MERGE_REL_PATH);
		expect(existsSync(file)).toBe(true);
		const raw = JSON.parse(readFileSync(file, 'utf8'));
		expect(raw.version).toBe(1);
		expect(raw.sourceBranch).toBe('br:/main/feat');
		expect(raw.strategy).toBe('keepSource');
		expect(raw.autoResolved).toHaveLength(1);
		expect(raw.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	it('read returns undefined when no record exists (no throw)', async () => {
		const result = await readPendingMerge(workspaceRoot);
		expect(result).toBeUndefined();
	});

	it('read round-trips a written record', async () => {
		await writePendingMerge(workspaceRoot, {
			sourceBranch: 'br:/x', targetBranch: 'br:/y',
			strategy: 'threeWayAuto', changesetId: 0,
			conflicts: [{
				path: '/a.cs', conflictIndex: 0,
				srcRevSpec: 'cs:1', dstRevSpec: 'cs:2',
				resolution: 'unresolved',
			}],
			autoResolved: [],
			mergedPaths: ['/a.cs'],
		});
		const record = await readPendingMerge(workspaceRoot);
		expect(record).toBeDefined();
		expect(record!.sourceBranch).toBe('br:/x');
		expect(record!.conflicts).toHaveLength(1);
		expect(record!.conflicts[0].resolution).toBe('unresolved');
	});

	it('read returns undefined for an unknown version (refuses unsupported records)', async () => {
		// Manually write a future-version file
		const fs = await import('fs/promises');
		await fs.mkdir(join(workspaceRoot, '.plastic', 'bpscm'), { recursive: true });
		await fs.writeFile(
			join(workspaceRoot, PENDING_MERGE_REL_PATH),
			JSON.stringify({ version: 999, junk: true }),
		);
		const record = await readPendingMerge(workspaceRoot);
		expect(record).toBeUndefined();
	});

	it('clear removes the file; idempotent on missing file', async () => {
		await writePendingMerge(workspaceRoot, {
			sourceBranch: 'br:/a', targetBranch: 'br:/b',
			strategy: 'manual', changesetId: 0,
			conflicts: [], autoResolved: [], mergedPaths: [],
		});
		expect(existsSync(join(workspaceRoot, PENDING_MERGE_REL_PATH))).toBe(true);
		await clearPendingMerge(workspaceRoot);
		expect(existsSync(join(workspaceRoot, PENDING_MERGE_REL_PATH))).toBe(false);
		// Second clear must not throw
		await expect(clearPendingMerge(workspaceRoot)).resolves.toBeUndefined();
	});

	it('updatePendingConflictResolution moves an unresolved conflict to autoResolved', async () => {
		await writePendingMerge(workspaceRoot, {
			sourceBranch: 'br:/x', targetBranch: 'br:/y',
			strategy: 'manual', changesetId: 0,
			conflicts: [
				{ path: '/a.cs', conflictIndex: 1, srcRevSpec: 'cs:1', dstRevSpec: 'cs:2', resolution: 'unresolved' },
				{ path: '/b.cs', conflictIndex: 2, srcRevSpec: 'cs:3', dstRevSpec: 'cs:4', resolution: 'unresolved' },
			],
			autoResolved: [],
			mergedPaths: ['/a.cs', '/b.cs'],
		});

		const ok = await updatePendingConflictResolution(workspaceRoot, '/a.cs', 'source');
		expect(ok).toBe(true);

		const record = await readPendingMerge(workspaceRoot);
		expect(record!.conflicts).toHaveLength(1);
		expect(record!.conflicts[0].path).toBe('/b.cs');
		expect(record!.autoResolved).toHaveLength(1);
		expect(record!.autoResolved[0].path).toBe('/a.cs');
		expect(record!.autoResolved[0].resolution).toBe('source');
	});

	it('updatePendingConflictResolution returns false when path is not tracked', async () => {
		await writePendingMerge(workspaceRoot, {
			sourceBranch: 'br:/x', targetBranch: 'br:/y',
			strategy: 'manual', changesetId: 0,
			conflicts: [], autoResolved: [], mergedPaths: [],
		});
		const ok = await updatePendingConflictResolution(workspaceRoot, '/nonexistent.cs', 'source');
		expect(ok).toBe(false);
	});
});
