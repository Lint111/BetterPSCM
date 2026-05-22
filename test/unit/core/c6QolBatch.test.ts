/**
 * Unit tests for the C6 QoL batch:
 *   - F7: buildMergeUnityReimportWarning — emits the warning when mergedPaths
 *         includes Unity-reimport-triggering extensions OR exceeds the bulk
 *         threshold; returns undefined otherwise.
 *   - F8: CliBackend.listBranches filter params (currentOnly / pattern / owner / since).
 *   - F12: CliBackend.listChangesetsOnBranch range query.
 *
 * F11 (backupNote text) is verified manually via grep; covering it in a unit
 * test would just duplicate the source string.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../../src/core/cmCli', () => ({
	execCm: vi.fn(),
	execCmToFile: vi.fn(),
	execCmWithContext: vi.fn(),
	execCmToFileWithContext: vi.fn(),
	getCmWorkspaceRoot: vi.fn(() => undefined),
	probeCmBinary: vi.fn(async () => '/fake/cm'),
}));

import { CliBackend } from '../../../src/core/backendCli';
import { execCm } from '../../../src/core/cmCli';
import { buildMergeUnityReimportWarning } from '../../../src/core/destructiveOps';
import { BULK_OPERATION_THRESHOLD } from '../../../src/core/safety';

const mockExecCm = vi.mocked(execCm);

// ────────────────────────────────────────────────────────────────────
// F7 — Unity reimport warning emission
// ────────────────────────────────────────────────────────────────────

describe('F7 — buildMergeUnityReimportWarning', () => {
	it('returns undefined for an empty path list', () => {
		expect(buildMergeUnityReimportWarning([])).toBeUndefined();
	});

	it('returns undefined when no Unity-reimport extension is touched and below threshold', () => {
		expect(buildMergeUnityReimportWarning(['/docs/readme.md', '/CHANGELOG.txt'])).toBeUndefined();
	});

	it('emits a warning when a .cs file is touched', () => {
		const w = buildMergeUnityReimportWarning(['/src/Player.cs']);
		expect(w).toBeDefined();
		expect(w).toContain('trigger Unity reimport');
		expect(w).toContain('Close Unity');
	});

	it('emits a warning when a .shader file is touched', () => {
		const w = buildMergeUnityReimportWarning(['/Assets/Shaders/Foo.shader']);
		expect(w).toBeDefined();
		expect(w).toContain('reimport');
	});

	it('emits a warning when .asmdef is touched (Unity-critical)', () => {
		const w = buildMergeUnityReimportWarning(['/Assets/Code/Foo.asmdef']);
		expect(w).toBeDefined();
	});

	it('emits a bulk warning when path count exceeds BULK_OPERATION_THRESHOLD even with no reimport ext', () => {
		const paths = Array.from({ length: BULK_OPERATION_THRESHOLD + 1 }, (_, i) => `/docs/file${i}.md`);
		const w = buildMergeUnityReimportWarning(paths);
		expect(w).toBeDefined();
		expect(w).toContain('above the bulk threshold');
	});

	it('reports both reimport-count and bulk note when both apply', () => {
		const paths = Array.from({ length: BULK_OPERATION_THRESHOLD + 1 }, (_, i) => `/src/file${i}.cs`);
		const w = buildMergeUnityReimportWarning(paths);
		expect(w).toBeDefined();
		expect(w).toContain('trigger Unity reimport');
		expect(w).toContain('above the bulk threshold');
	});
});

// ────────────────────────────────────────────────────────────────────
// F8 — listBranches filters
// ────────────────────────────────────────────────────────────────────

describe('F8 — CliBackend.listBranches filters', () => {
	let backend: CliBackend;

	beforeEach(() => {
		vi.clearAllMocks();
		backend = new CliBackend();
	});

	it('without options, behaves like the v0.4 listBranches', async () => {
		mockExecCm.mockResolvedValueOnce({
			stdout: '/main#1#alice@org#2026-01-01T00:00:00Z#main\n',
			stderr: '', exitCode: 0,
		});

		await backend.listBranches();
		// Argv should not contain a `where` clause.
		const argv = mockExecCm.mock.calls[0]![0];
		expect(argv).toContain('find');
		expect(argv).toContain('branch');
		expect(argv.find((a: string) => a.startsWith('where '))).toBeUndefined();
	});

	it('passes owner into the cm find where clause', async () => {
		mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
		await backend.listBranches({ owner: 'alice@org' });
		const argv = mockExecCm.mock.calls[0]![0];
		const whereArg = argv.find((a: string) => a.startsWith('where '));
		expect(whereArg).toContain("owner = 'alice@org'");
	});

	it('passes since (ISO date) into the cm find where clause', async () => {
		mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
		await backend.listBranches({ since: '2026-05-01' });
		const argv = mockExecCm.mock.calls[0]![0];
		const whereArg = argv.find((a: string) => a.startsWith('where '));
		expect(whereArg).toContain("date >= '2026-05-01'");
	});

	it('combines owner + since with `and`', async () => {
		mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
		await backend.listBranches({ owner: 'alice', since: '2026-05-01' });
		const argv = mockExecCm.mock.calls[0]![0];
		const whereArg = argv.find((a: string) => a.startsWith('where '));
		expect(whereArg).toContain(' and ');
		expect(whereArg).toContain("owner = 'alice'");
		expect(whereArg).toContain("date >= '2026-05-01'");
	});

	it('applies pattern client-side (case-insensitive substring)', async () => {
		mockExecCm.mockResolvedValueOnce({
			stdout: [
				'/main#1#alice@org#2026-01-01T00:00:00Z#main',
				'/main/feature-foo#2#alice@org#2026-01-01T00:00:00Z#feature',
				'/main/feature-bar#3#alice@org#2026-01-01T00:00:00Z#bar',
			].join('\n'),
			stderr: '', exitCode: 0,
		});

		const branches = await backend.listBranches({ pattern: 'feature' });
		expect(branches.map(b => b.name)).toEqual(['/main/feature-foo', '/main/feature-bar']);
	});

	it('escapes single quotes in owner filter (SQL-style)', async () => {
		mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
		await backend.listBranches({ owner: "o'reilly" });
		const argv = mockExecCm.mock.calls[0]![0];
		const whereArg = argv.find((a: string) => a.startsWith('where '));
		expect(whereArg).toContain("owner = 'o''reilly'");
	});
});

// ────────────────────────────────────────────────────────────────────
// F12 — listChangesetsOnBranch range query
// ────────────────────────────────────────────────────────────────────

describe('F12 — CliBackend.listChangesetsOnBranch', () => {
	let backend: CliBackend;

	beforeEach(() => {
		vi.clearAllMocks();
		backend = new CliBackend();
	});

	it('builds a where clause with branch + range bounds', async () => {
		mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });

		await backend.listChangesetsOnBranch('/main', { since: 100, until: 200, limit: 50 });
		const argv = mockExecCm.mock.calls[0]![0];

		const whereArg = argv.find((a: string) => a.startsWith('where '));
		expect(whereArg).toContain("branch='/main'");
		expect(whereArg).toContain('changesetid >= 100');
		expect(whereArg).toContain('changesetid <= 200');
		expect(whereArg).toContain('order by changesetid desc');
		// F15 regression guard: `cm find` doesn't support --limit. The wrapper
		// must NOT pass it in argv (slices client-side instead).
		expect(argv.find((a: string) => a.startsWith('--limit'))).toBeUndefined();
	});

	it('slices client-side when limit < returned-row count (F15)', async () => {
		// cm returns 3 records; caller asked for limit=2.
		const stdout = [
			'@@CS@@10#/main#alice#2026-05-01T10:00:00Z#9#a',
			'@@CS@@9#/main#alice#2026-05-01T09:00:00Z#8#b',
			'@@CS@@8#/main#alice#2026-05-01T08:00:00Z#7#c',
		].join('');
		mockExecCm.mockResolvedValueOnce({ stdout, stderr: '', exitCode: 0 });

		const out = await backend.listChangesetsOnBranch('/main', { limit: 2 });
		expect(out).toHaveLength(2);
		expect(out[0].id).toBe(10);
		expect(out[1].id).toBe(9);
	});

	it('works with only `since` (open upper bound)', async () => {
		mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
		await backend.listChangesetsOnBranch('/main', { since: 100 });
		const argv = mockExecCm.mock.calls[0]![0];
		const whereArg = argv.find((a: string) => a.startsWith('where '));
		expect(whereArg).toContain('changesetid >= 100');
		expect(whereArg).not.toContain('changesetid <=');
	});

	it('returns parsed ChangesetInfo records', async () => {
		mockExecCm.mockResolvedValueOnce({
			stdout: '@@CS@@42#/main#alice@org#2026-05-01T10:00:00Z#41#feat: thing',
			stderr: '', exitCode: 0,
		});

		const out = await backend.listChangesetsOnBranch('/main');
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({
			id: 42, branch: '/main', owner: 'alice@org',
			parent: 41, comment: 'feat: thing',
		});
	});

	it('escapes single quotes in branch spec', async () => {
		mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
		await backend.listChangesetsOnBranch("/main/o'reilly");
		const argv = mockExecCm.mock.calls[0]![0];
		const whereArg = argv.find((a: string) => a.startsWith('where '));
		expect(whereArg).toContain("branch='/main/o''reilly'");
	});

	it('throws when cm exits non-zero', async () => {
		mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: 'unknown branch', exitCode: 1 });
		await expect(backend.listChangesetsOnBranch('/missing')).rejects.toThrow(/find changeset failed/);
	});
});
