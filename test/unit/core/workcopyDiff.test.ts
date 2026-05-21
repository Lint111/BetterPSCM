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

	/** Stub `cm cat <path> --raw` to return the given content. */
	function mockBaseContent(content: string | Buffer): void {
		// Plastic's cat output is bytes read via Buffer.from(stdout, 'binary')
		// — so we encode the canned content the same way the wrapper expects.
		mockExecCm.mockResolvedValueOnce({
			stdout: typeof content === 'string' ? content : content.toString('binary'),
			stderr: '', exitCode: 0,
		});
	}

	it('returns unchanged=true when working copy is byte-identical to base', async () => {
		mockBaseContent('hello world\n');
		writeWorkcopy('foo.txt', 'hello world\n');

		const result = await backend.getWorkcopyDiff('foo.txt');
		expect(result.unchanged).toBe(true);
		expect(result.isBinary).toBe(false);
		expect(result.diff).toBe('');
		expect(result.workcopyBytes).toBe(result.baseBytes);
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
		expect(result.baseBytes).toBe(6);
	});

	it('throws when working copy file does not exist on disk', async () => {
		mockBaseContent('hello\n');
		// Don't write the workcopy file
		await expect(backend.getWorkcopyDiff('missing.txt')).rejects.toThrow(/Could not read working copy/);
	});

	it('throws when base revision content cannot be fetched (cm cat fails)', async () => {
		mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: 'not found', exitCode: 1 });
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
});
