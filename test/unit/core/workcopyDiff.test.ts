/**
 * Tests for CliBackend.getWorkcopyDiff (C5).
 *
 * Mocks `_execCm` (for cm cat) and writes real workspace files to a tempdir.
 * The diff package itself is exercised end-to-end — we don't mock its output
 * because the value of the test is locking the shape of the unified diff we
 * return to MCP clients.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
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
import { writeFile, mkdir } from 'fs/promises';

const mockExecCm = vi.mocked(execCmWithContext);

describe('CliBackend.getWorkcopyDiff (C5)', () => {
	let workspaceRoot: string;
	let backend: CliBackend;

	beforeEach(() => {
		vi.clearAllMocks();
		workspaceRoot = mkdtempSync(join(tmpdir(), 'bpscm-workcopy-'));
		const ctx = createPlasticContext({ workspaceRoot, cmPath: '/fake/cm' });
		backend = new CliBackend(ctx);
	});

	afterEach(() => {
		rmSync(workspaceRoot, { recursive: true, force: true });
	});

	function writeWorkcopy(relPath: string, content: string | Buffer): void {
		const abs = join(workspaceRoot, relPath);
		mkdirSync(join(abs, '..'), { recursive: true });
		writeFileSync(abs, content);
	}

	/**
	 * Stub cm cat → write canned content to whatever --file= path the
	 * wrapper picks. 0.5.2 routes cat through `cm cat <path> --file=<temp>`
	 * + fs.readFile, so the mock needs to put bytes on disk where the
	 * wrapper expects to read them.
	 *
	 * Post-0.6 diff fix: getBaseRevisionContent now resolves workspace HEAD
	 * via `cm wi` before falling back to bare cm cat. We use a default
	 * mockImplementation that handles BOTH:
	 *   - cm wi --machinereadable → returns empty so HEAD-resolution skips.
	 *   - cm cat <path> --file=… → writes the canned content to disk.
	 * Anything else returns exitCode 0 + empty so cm find revision (HEAD →
	 * revid translation) silently fails too, falling through to bare cat.
	 */
	function mockBaseContent(content: string | Buffer): void {
		mockExecCm.mockImplementation(async (_ctx: unknown, argv: string[]) => {
			const verb = argv[0];
			if (verb === 'cat') {
				const fileArg = argv.find((a) => a.startsWith('--file='));
				if (fileArg) {
					const target = fileArg.substring('--file='.length);
					const isRel = !target.startsWith('/') && !/^[A-Za-z]:/.test(target);
					const absTarget = isRel ? join(workspaceRoot, target) : target;
					await mkdir(join(absTarget, '..'), { recursive: true }).catch(() => {});
					await writeFile(absTarget, typeof content === 'string' ? Buffer.from(content) : content);
				}
				return { stdout: '', stderr: '', exitCode: 0 };
			}
			// cm wi / cm find revision / etc. — return empty so the HEAD
			// resolution path bows out gracefully and we land on bare cat.
			return { stdout: '', stderr: '', exitCode: 0 };
		});
	}

	it('returns unchanged=true when working copy is byte-identical to base', async () => {
		mockBaseContent('hello world\n');
		writeWorkcopy('foo.txt', 'hello world\n');

		const result = await backend.getWorkcopyDiff('foo.txt');
		expect(result.unchanged).toBe(true);
		expect(result.isBinary).toBe(false);
		expect(result.diff).toBe('');
		expect(result.workcopyBytes).toBe(result.comparisonBytes);
		expect(result.against).toBe('base');
	});

	it('returns unified-diff text when working copy differs', async () => {
		mockBaseContent('line one\nline two\nline three\n');
		writeWorkcopy('foo.txt', 'line one\nLINE TWO\nline three\n');

		const result = await backend.getWorkcopyDiff('foo.txt');
		expect(result.unchanged).toBe(false);
		expect(result.isBinary).toBe(false);
		// The diff package's createTwoFilesPatch shape:
		expect(result.diff).toMatch(/Index: foo\.txt/);
		expect(result.diff).toContain('-line two');
		expect(result.diff).toContain('+LINE TWO');
	});

	it('uses the same path on both sides of the patch header (apply-safe)', async () => {
		mockBaseContent('a\n');
		writeWorkcopy('src/file.cs', 'b\n');

		const result = await backend.getWorkcopyDiff('src/file.cs');
		// Patch header should have both `---` and `+++` referencing the same path
		// so the diff can be applied to either workspace or base via `patch`.
		expect(result.diff).toMatch(/--- src\/file\.cs/);
		expect(result.diff).toMatch(/\+\+\+ src\/file\.cs/);
	});

	it('marks isBinary=true when first 8 KB contains a NUL byte', async () => {
		const baseBytes = Buffer.from([1, 2, 3, 0, 4, 5]);  // NUL in middle
		mockBaseContent(baseBytes);
		writeWorkcopy('binary.dat', Buffer.from([1, 2, 3, 0, 4, 5, 6]));

		const result = await backend.getWorkcopyDiff('binary.dat');
		expect(result.unchanged).toBe(false);
		expect(result.isBinary).toBe(true);
		expect(result.diff).toBe('');
		// Size counters still populated so caller knows something changed
		expect(result.workcopyBytes).toBe(7);
		expect(result.comparisonBytes).toBe(6);
	});

	it('throws when working copy file does not exist on disk', async () => {
		mockBaseContent('hello\n');
		// Don't write the workcopy file
		await expect(backend.getWorkcopyDiff('missing.txt')).rejects.toThrow(/Could not read working copy/);
	});

	it('throws when base revision content cannot be fetched (cm cat fails)', async () => {
		// Explicitly set a persistent verb-dispatcher: cm wi / cm find return
		// empty (HEAD-resolution bows out cleanly), cm cat hard-fails. Use a
		// full mockImplementation so it overrides any prior test's leak —
		// vi.clearAllMocks() clears call history but NOT implementations, so a
		// one-time mockResolvedValueOnce here would only intercept the cm wi
		// call and the persistent impl from a prior mockBaseContent would
		// happily serve the cm cat with success bytes.
		mockExecCm.mockImplementation(async (_ctx: unknown, argv: string[]) => {
			if (argv[0] === 'cat') {
				return { stdout: '', stderr: 'not found', exitCode: 1 };
			}
			return { stdout: '', stderr: '', exitCode: 0 };
		});
		writeWorkcopy('foo.txt', 'content\n');
		await expect(backend.getWorkcopyDiff('foo.txt')).rejects.toThrow(/base revision/);
	});

	it('handles absolute paths by reading from disk directly', async () => {
		mockBaseContent('aaa\n');
		const absPath = join(workspaceRoot, 'sub/abs-file.txt');
		mkdirSync(join(absPath, '..'), { recursive: true });
		writeFileSync(absPath, 'bbb\n');

		const result = await backend.getWorkcopyDiff(absPath);
		expect(result.unchanged).toBe(false);
		expect(result.diff).toContain('-aaa');
		expect(result.diff).toContain('+bbb');
	});

	// F17 — against='mergeSrc' / 'mergeDst' diffs the workcopy against a
	// merge contributor revspec pulled from .plastic/bpscm/last-merge.json.

	it('against="mergeSrc" diffs workcopy vs the src revspec from pending merge', async () => {
		// Set up a pending-merge record with a known src/dst revspec.
		const { writePendingMerge } = await import('../../../src/core/pendingMergeStore');
		await writePendingMerge(workspaceRoot, {
			sourceBranch: 'br:/main/feat',
			targetBranch: 'br:/main',
			strategy: 'keepSource',
			changesetId: 100,
			conflicts: [],
			autoResolved: [{
				path: '/foo.cs',
				conflictIndex: 1,
				srcRevSpec: 'cs:20',
				dstRevSpec: 'cs:30',
				baseRevSpec: 'cs:10',
				resolution: 'source',
			}],
			mergedPaths: ['/foo.cs'],
		});

		// Workcopy has src-merged content; mock the src revspec fetch
		// (which goes through catRevision → mock --file= writeback).
		writeWorkcopy('foo.cs', 'src content (merged)\n');
		mockBaseContent('SRC contributor content\n');

		const result = await backend.getWorkcopyDiff('foo.cs', 'mergeSrc');
		expect(result.against).toBe('mergeSrc');
		expect(result.comparisonRevSpec).toBe('cs:20');
		expect(result.unchanged).toBe(false);
		// The diff label should reference src, not "base revision".
		expect(result.diff).toContain('src (cs:20)');
	});

	it('against="mergeDst" picks the dst revspec from the record', async () => {
		const { writePendingMerge } = await import('../../../src/core/pendingMergeStore');
		await writePendingMerge(workspaceRoot, {
			sourceBranch: 'br:/x', targetBranch: 'br:/y',
			strategy: 'keepDestination', changesetId: 50,
			conflicts: [],
			autoResolved: [{
				path: '/path/foo.cs', conflictIndex: 0,
				srcRevSpec: 'cs:11', dstRevSpec: 'cs:22',
				resolution: 'destination',
			}],
			mergedPaths: ['/path/foo.cs'],
		});

		writeWorkcopy('path/foo.cs', 'merged\n');
		mockBaseContent('dst contributor\n');

		const result = await backend.getWorkcopyDiff('path/foo.cs', 'mergeDst');
		expect(result.against).toBe('mergeDst');
		expect(result.comparisonRevSpec).toBe('cs:22');
	});

	it('against="mergeSrc" throws when no pending merge exists', async () => {
		writeWorkcopy('foo.cs', 'workcopy\n');
		await expect(backend.getWorkcopyDiff('foo.cs', 'mergeSrc'))
			.rejects.toThrow(/pending merge record/);
	});

	it('against="mergeSrc" throws when path is not tracked in the merge', async () => {
		const { writePendingMerge } = await import('../../../src/core/pendingMergeStore');
		await writePendingMerge(workspaceRoot, {
			sourceBranch: 'br:/a', targetBranch: 'br:/b',
			strategy: 'keepSource', changesetId: 1,
			conflicts: [], autoResolved: [], mergedPaths: [],
		});
		writeWorkcopy('foo.cs', 'wc\n');
		await expect(backend.getWorkcopyDiff('foo.cs', 'mergeSrc'))
			.rejects.toThrow(/not tracked in the most recent merge/);
	});

	// F22 (D3, 0.7.0): MergeConflictInfo stores src/dst as bare `cs:N` strings.
	// Pre-fix, getFileContent('cs:1256') went to `cm cat cs:1256` which cats
	// the WHOLE CHANGESET, not a specific file — call failed with "Could not
	// fetch cs:1256". The fix wraps cs:N → serverpath:/<conflict.path>#cs:N
	// before the fetch.
	it('F22 — wraps a bare cs:N revspec into serverpath:/<path>#cs:N before fetch', async () => {
		const { writePendingMerge } = await import('../../../src/core/pendingMergeStore');
		await writePendingMerge(workspaceRoot, {
			sourceBranch: '/main/development',
			targetBranch: '/main/development/task 897 - RMB stops working',
			strategy: 'keepSource',
			changesetId: 1349,
			conflicts: [],
			autoResolved: [{
				path: '/Assets/Scripts/Player/MonoBehaviours/UCC.cs',
				conflictIndex: 0,
				srcRevSpec: 'cs:1338',
				dstRevSpec: 'cs:1256',
				baseRevSpec: 'cs:1200',
				resolution: 'source',
			}],
			mergedPaths: ['/Assets/Scripts/Player/MonoBehaviours/UCC.cs'],
		});

		writeWorkcopy('Assets/Scripts/Player/MonoBehaviours/UCC.cs', 'merged\n');
		mockBaseContent('dst content\n');

		const result = await backend.getWorkcopyDiff(
			'Assets/Scripts/Player/MonoBehaviours/UCC.cs',
			'mergeDst',
		);
		expect(result.against).toBe('mergeDst');
		expect(result.comparisonRevSpec).toBe('cs:1256');
		// Verify the wrapped revspec hit cm — at least one cat call should
		// have used the serverpath:/...#cs:1256 form. With my catAtChangeset
		// fallback chain, the eventual cat may be `revid:N` (after a find
		// revision succeeded) or the direct serverpath:/...#cs:1256.
		// Either way, the bare `cs:1256` form must NOT have hit cm cat.
		//
		// NOTE: this file mocks execCmWithContext, whose signature is
		// (ctx, argv, ...). So c[1] is the argv (not c[0]).
		const cats = mockExecCm.mock.calls.filter((c) => c[1] && (c[1] as string[])[0] === 'cat');
		expect(cats.length).toBeGreaterThan(0);
		const bareCsCat = cats.find((c) => (c[1] as string[]).includes('cs:1256'));
		expect(bareCsCat, 'getFileContent must NOT pass bare cs:N to cm cat — it cats the whole changeset').toBeUndefined();
	});
});
