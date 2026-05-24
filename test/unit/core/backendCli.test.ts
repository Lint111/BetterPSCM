import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execCm, execCmToFile, execCmStreaming, getCmWorkspaceRoot } from '../../../src/core/cmCli';

vi.mock('../../../src/core/cmCli', () => ({
	execCm: vi.fn(),
	execCmToFile: vi.fn(),
	execCmStreaming: vi.fn(),
	execCmStreamingWithContext: vi.fn(),
	execCmWithContext: vi.fn(),
	execCmToFileWithContext: vi.fn(),
	getCmWorkspaceRoot: vi.fn(() => undefined),
}));

vi.mock('../../../src/util/plasticDetector', () => ({
	hasPlasticWorkspace: vi.fn(() => false),
	detectWorkspace: vi.fn(),
}));

vi.mock('fs/promises', () => ({
	readFile: vi.fn(),
	// unlink defaults to a resolved Promise so the .catch() in catRevision's
	// finally block doesn't choke on undefined when individual tests forget
	// to seed the return value.
	unlink: vi.fn().mockResolvedValue(undefined),
	// mkdir is called by catRevision to ensure .plastic/bpscm/ exists when
	// a workspace root is present; the no-workspace test path skips it.
	mkdir: vi.fn().mockResolvedValue(undefined),
}));

import { CliBackend } from '../../../src/core/backendCli';
import { readFile } from 'fs/promises';

const mockExecCm = vi.mocked(execCm);
const mockExecCmToFile = vi.mocked(execCmToFile);
const mockExecCmStreaming = vi.mocked(execCmStreaming);
const mockReadFile = vi.mocked(readFile);
const mockGetCmWorkspaceRoot = vi.mocked(getCmWorkspaceRoot);

describe('CliBackend', () => {
	let backend: CliBackend;

	beforeEach(() => {
		vi.clearAllMocks();
		backend = new CliBackend();
	});

	it('has name "cm CLI"', () => {
		expect(backend.name).toBe('cm CLI');
	});

	describe('getStatus', () => {
		it('parses machine-readable status output', async () => {
			mockExecCm.mockResolvedValue({
				stdout: [
					'STATUS cs:42 rep:DAPrototype org@cloud',
					'CH /src/foo.ts False NO_MERGE',
					'AD /src/bar.ts False NO_MERGE',
					'PR /src/baz.ts False NO_MERGE',
				].join('\n'),
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getStatus(true);
			expect(result.changes).toHaveLength(3);
			expect(result.changes[0]).toEqual({
				path: '/src/foo.ts',
				changeType: 'changed',
				dataType: 'File',
			});
			expect(result.changes[1].changeType).toBe('added');
			expect(result.changes[2].changeType).toBe('private');
		});

		it('filters private files when showPrivate=false', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'CH /src/foo.ts False NO_MERGE\nPR /src/baz.ts False NO_MERGE\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getStatus(false);
			expect(result.changes).toHaveLength(1);
			expect(result.changes[0].changeType).toBe('changed');
		});

		it('returns empty changes for empty workspace', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'STATUS cs:42 rep:DAPrototype org@cloud\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getStatus(true);
			expect(result.changes).toHaveLength(0);
		});

		it('parses directory changes', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'AD /src/newdir True NO_MERGE\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getStatus(true);
			expect(result.changes[0].dataType).toBe('Directory');
		});

		it('strips workspace root from absolute paths', async () => {
			mockGetCmWorkspaceRoot.mockReturnValue('C:\\GitHub\\Divine Ambition\\DAPrototype');
			mockExecCm.mockResolvedValue({
				stdout: [
					'CH C:\\GitHub\\Divine Ambition\\DAPrototype\\Assets\\Scripts\\Foo.cs False NO_MERGE',
					'AD C:\\GitHub\\Divine Ambition\\DAPrototype\\Assets\\Prefabs\\Bar.prefab False NO_MERGE',
					'PR C:\\GitHub\\Divine Ambition\\DAPrototype\\Assets\\_Recovery False NO_MERGE',
				].join('\n'),
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getStatus(true);
			expect(result.changes).toHaveLength(3);
			expect(result.changes[0].path).toBe('Assets/Scripts/Foo.cs');
			expect(result.changes[1].path).toBe('Assets/Prefabs/Bar.prefab');
			expect(result.changes[2].path).toBe('Assets/_Recovery');
		});

		it('throws on non-zero exit code', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '',
				stderr: 'Error: workspace not found',
				exitCode: 1,
			});

			await expect(backend.getStatus(true)).rejects.toThrow('cm status failed');
		});

		it('maps all known change type codes', async () => {
			const codes = ['CH', 'AD', 'CO', 'DE', 'LD', 'MV', 'RP', 'CP', 'IG', 'HD'];
			const expected = ['changed', 'added', 'checkedOut', 'deleted', 'locallyDeleted', 'moved', 'replaced', 'copied', 'ignored', 'changed'];

			for (let i = 0; i < codes.length; i++) {
				mockExecCm.mockResolvedValue({
					stdout: `${codes[i]} /file.ts False NO_MERGE\n`,
					stderr: '',
					exitCode: 0,
				});
				const result = await backend.getStatus(true);
				expect(result.changes[0].changeType).toBe(expected[i]);
			}
		});

		it('handles compound type codes (e.g. "AD LD" for added then locally deleted)', async () => {
			mockGetCmWorkspaceRoot.mockReturnValue('C:\\GitHub\\Divine Ambition\\DAPrototype');
			mockExecCm.mockResolvedValue({
				stdout: [
					'AD LD C:\\GitHub\\Divine Ambition\\DAPrototype\\Assets\\Scripts\\Foo.meta False NO_MERGES',
					'CH C:\\GitHub\\Divine Ambition\\DAPrototype\\Assets\\Scripts\\Bar.cs False NO_MERGES',
				].join('\n'),
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getStatus(true);
			expect(result.changes).toHaveLength(2);
			// Compound "AD LD" should resolve to the second (more specific) type
			expect(result.changes[0].changeType).toBe('locallyDeleted');
			expect(result.changes[0].path).toBe('Assets/Scripts/Foo.meta');
			// Regular single type still works
			expect(result.changes[1].changeType).toBe('changed');
			expect(result.changes[1].path).toBe('Assets/Scripts/Bar.cs');
		});

		it('handles compound type codes with spaces in path', async () => {
			mockGetCmWorkspaceRoot.mockReturnValue('C:\\GitHub\\Divine Ambition\\DAPrototype');
			mockExecCm.mockResolvedValue({
				stdout: 'AD LD C:\\GitHub\\Divine Ambition\\DAPrototype\\Assets\\Default Chain\\File 1.meta False NO_MERGES\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getStatus(true);
			expect(result.changes).toHaveLength(1);
			expect(result.changes[0].changeType).toBe('locallyDeleted');
			expect(result.changes[0].path).toBe('Assets/Default Chain/File 1.meta');
		});

		it('handles compound MV CO (moved + edited) by preserving move semantics and capturing sourcePath', async () => {
			mockGetCmWorkspaceRoot.mockReturnValue('C:\\GitHub\\Divine Ambition\\DAPrototype');
			mockExecCm.mockResolvedValue({
				stdout: [
					// "MV CO <oldAbsPath> <newAbsPath> <isDir> <merge>"
					'MV CO C:\\GitHub\\Divine Ambition\\DAPrototype\\Assets\\Old.cs C:\\GitHub\\Divine Ambition\\DAPrototype\\Assets\\New.cs False NO_MERGES',
				].join('\n'),
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getStatus(true);
			expect(result.changes).toHaveLength(1);
			// Move semantics preserved — must NOT collapse to checkedOut
			expect(result.changes[0].changeType).toBe('moved');
			expect(result.changes[0].path).toBe('Assets/New.cs');
			expect(result.changes[0].sourcePath).toBe('Assets/Old.cs');
		});
	});

	describe('getCurrentBranch', () => {
		it('reads branch from .plastic/plastic.selector when available', async () => {
			const { hasPlasticWorkspace, detectWorkspace } = await import('../../../src/util/plasticDetector');
			vi.mocked(hasPlasticWorkspace).mockReturnValue(true);
			vi.mocked(detectWorkspace).mockReturnValue({
				workspaceName: 'test', workspaceGuid: 'guid',
				organizationName: 'org', repositoryName: 'repo',
				currentBranch: '/main/Tech/Feature', isCloud: true,
				serverUrl: 'https://example.com',
			});
			mockGetCmWorkspaceRoot.mockReturnValue('/project');

			const branch = await backend.getCurrentBranch();
			expect(branch).toBe('/main/Tech/Feature');
		});

		it('falls back to cm wi when .plastic not available', async () => {
			const { hasPlasticWorkspace } = await import('../../../src/util/plasticDetector');
			vi.mocked(hasPlasticWorkspace).mockReturnValue(false);

			// cm wi returns changeset ID
			mockExecCm.mockResolvedValueOnce({
				stdout: 'CS 42 cs:42@rep:Repo@org',
				stderr: '',
				exitCode: 0,
			});
			// cm find changeset returns branch
			mockExecCm.mockResolvedValueOnce({
				stdout: '/main/Feature\n',
				stderr: '',
				exitCode: 0,
			});

			const branch = await backend.getCurrentBranch();
			expect(branch).toBe('/main/Feature');
		});

		it('returns undefined when all methods fail', async () => {
			const { hasPlasticWorkspace } = await import('../../../src/util/plasticDetector');
			vi.mocked(hasPlasticWorkspace).mockReturnValue(false);

			mockExecCm.mockResolvedValue({
				stdout: 'UNEXPECTED OUTPUT',
				stderr: '',
				exitCode: 0,
			});

			const branch = await backend.getCurrentBranch();
			expect(branch).toBeUndefined();
		});
	});

	// B3 (0.5.3): backend.getCurrentChangesetId returns HEAD instead of
	// the silently-wrong cs:0 default that bpscm.createLabel previously fell
	// back to. Used by the VS Code label command to pre-fill its input.
	describe('getCurrentChangesetId', () => {
		it('extracts the CS N prefix from cm wi --machinereadable output', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'CS 42 cs:42@rep:Repo@org',
				stderr: '', exitCode: 0,
			});
			expect(await backend.getCurrentChangesetId()).toBe(42);
		});

		it('returns undefined when cm wi exits non-zero', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: 'broken', exitCode: 1 });
			expect(await backend.getCurrentChangesetId()).toBeUndefined();
		});

		it('returns undefined when cm wi output has no CS prefix', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'UNEXPECTED OUTPUT',
				stderr: '', exitCode: 0,
			});
			expect(await backend.getCurrentChangesetId()).toBeUndefined();
		});

		it('returns undefined when the parsed id is 0 or negative', async () => {
			// cs:0 is the empty-initial changeset; treating it as a valid HEAD
			// would re-introduce the B3 bug. The method must reject it.
			mockExecCm.mockResolvedValue({
				stdout: 'CS 0 cs:0@rep:Repo@org',
				stderr: '', exitCode: 0,
			});
			expect(await backend.getCurrentChangesetId()).toBeUndefined();
		});
	});

	describe('checkin', () => {
		it('parses changeset ID from output', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'cs:123 on br:/main/Feature',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.checkin(['/src/foo.ts'], 'fix bug');
			expect(result.changesetId).toBe(123);
			expect(result.branchName).toContain('main');
		});

		it('throws on non-zero exit code', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '',
				stderr: 'nothing to checkin',
				exitCode: 1,
			});

			await expect(backend.checkin(['/foo'], 'msg')).rejects.toThrow('cm checkin failed');
		});

		it('throws when changeset ID not parseable', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'some unexpected output',
				stderr: '',
				exitCode: 0,
			});

			await expect(backend.checkin(['/foo'], 'msg')).rejects.toThrow('could not parse changeset ID');
		});

		it('passes comment and paths to execCm', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'cs:1',
				stderr: '',
				exitCode: 0,
			});

			await backend.checkin(['/a.ts', '/b.ts'], 'my comment');
			expect(mockExecCm).toHaveBeenCalledWith([
				'checkin', '-c=my comment', '--machinereadable', '/a.ts', '/b.ts',
			]);
		});

		// 0.6.0 follow-up: cm checkin --machinereadable on modern Plastic
		// versions doesn't always echo the branch — the parser used to fall
		// back to the literal string "unknown" and log "checkin result:
		// changeset N on branch unknown". Now the parser tries
		// getCurrentBranch() when the regex misses.
		it('falls back to getCurrentBranch when output has no br: line', async () => {
			mockExecCm.mockImplementation(async (argv: string[]) => {
				if (argv[0] === 'checkin') {
					return { stdout: 'cs:1350', stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'wi') {
					return { stdout: 'CS 1350 ...', stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'find' && argv[1] === 'changeset') {
					return {
						stdout: '/main/development/task 897 - RMB stops working\n',
						stderr: '',
						exitCode: 0,
					};
				}
				return { stdout: '', stderr: '', exitCode: 0 };
			});

			const result = await backend.checkin(['/foo.cs'], 'msg');
			expect(result.changesetId).toBe(1350);
			expect(result.branchName).toBe('/main/development/task 897 - RMB stops working');
		});

		it('parses branch names containing spaces from a br: line', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'NEWCS cs:1350 br:/main/development/task 897 - RMB stops working',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.checkin(['/foo.cs'], 'msg');
			expect(result.changesetId).toBe(1350);
			expect(result.branchName).toBe('/main/development/task 897 - RMB stops working');
		});
	});

	describe('getFileContent', () => {
		// 0.5.1: catRevision now runs `cm cat <rev> --file=<temp>` and reads
		// the temp via fs.readFile, so cm writes bytes directly via its own
		// File I/O (skipping the broken stdout encoding pipeline). Tests
		// mock execCm + readFile to canned values that simulate the on-disk
		// temp file.

		it('returns Uint8Array on success', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
			mockReadFile.mockResolvedValue(Buffer.from('file content here'));

			const result = await backend.getFileContent('revid:42');
			expect(result).toBeInstanceOf(Buffer);
			expect(result?.toString()).toBe('file content here');
		});

		it('returns undefined when cm cat fails', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: 'object not found', exitCode: 1 });

			const result = await backend.getFileContent('revid:999');
			expect(result).toBeUndefined();
		});

		it('converts bare serverpath to workspace-relative path for cm cat', async () => {
			// Post-0.6 (diff fix): getFileContent for bare serverpath first
			// runs `cm wi --machinereadable` to resolve workspace HEAD so the
			// base side comes from the loaded base, not the working copy. When
			// wi returns nothing parseable, the code falls back to bare cm cat
			// — which is the path this test still locks down.
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
			mockReadFile.mockResolvedValue(Buffer.from('base content'));

			const result = await backend.getFileContent('serverpath:/Assets/Scripts/Foo.cs');
			expect(result).toBeInstanceOf(Buffer);
			expect(result?.toString()).toBe('base content');
			// Find the cm cat call (may not be the first — HEAD-resolution
			// runs cm wi first, then a possible cm find revision before falling
			// through to the bare-cat fallback we're locking here).
			const catCall = mockExecCm.mock.calls.find((c) => c[0][0] === 'cat');
			expect(catCall, 'expected at least one cm cat call').toBeDefined();
			const argv = catCall![0];
			expect(argv[1]).toBe('Assets/Scripts/Foo.cs');
			expect(argv[2]).toMatch(/^--file=/);
		});

		it('handles serverpath#cs:N format via revision resolution', async () => {
			// First call: cm find revision (returns the revid via stdout).
			mockExecCm.mockResolvedValueOnce({
				stdout: '123\n',
				stderr: '',
				exitCode: 0,
			});
			// Second call: cm cat revid:123 --file=<temp> (just an exitCode).
			mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
			mockReadFile.mockResolvedValueOnce(Buffer.from('revision content'));

			const result = await backend.getFileContent('serverpath:/Assets/Foo.cs#cs:42');
			expect(result).toBeInstanceOf(Buffer);
			expect(result?.toString()).toBe('revision content');
		});

		// 0.5.1 regression guard for GitHub issue #1: multi-byte UTF-8
		// characters must round-trip through getFileContent unchanged.
		it('preserves multi-byte UTF-8 (Japanese / emoji) byte-for-byte', async () => {
			const original = Buffer.from('こんにちは — café 🌸\n', 'utf8');
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
			mockReadFile.mockResolvedValue(original);

			const result = await backend.getFileContent('revid:7');
			expect(result).toBeInstanceOf(Buffer);
			// Byte-equal: no latin1 truncation, no encoding round-trip mangling.
			expect(Buffer.from(result!).equals(original)).toBe(true);
			expect(result!.toString('utf8')).toBe('こんにちは — café 🌸\n');
		});
	});

	describe('listBranches', () => {
		it('parses branch lines from cm find branch', async () => {
			mockExecCm.mockResolvedValue({
				stdout: [
					'/main#1#alice#2026-01-01#initial',
					'/main/feature#2#bob#2026-01-02#wip',
				].join('\n'),
				stderr: '',
				exitCode: 0,
			});

			const branches = await backend.listBranches();
			expect(branches).toHaveLength(2);
			expect(branches[0]).toEqual({
				id: 1, name: '/main', owner: 'alice', date: '2026-01-01',
				comment: 'initial', isMain: true,
			});
			expect(branches[1].name).toBe('/main/feature');
			expect(branches[1].isMain).toBe(false);
			expect(branches[1].comment).toBe('wip');
		});

		it('returns empty array for empty output', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
			const branches = await backend.listBranches();
			expect(branches).toHaveLength(0);
		});

		it('throws on non-zero exit code', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: 'error', exitCode: 1 });
			await expect(backend.listBranches()).rejects.toThrow('cm find branch failed');
		});

		it('skips malformed lines', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '/main#1#alice#2026-01-01#initial\nbadline\n',
				stderr: '',
				exitCode: 0,
			});
			const branches = await backend.listBranches();
			expect(branches).toHaveLength(1);
		});
	});

	describe('createBranch', () => {
		it('calls cm branch create with name', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			const result = await backend.createBranch('feature-x');
			expect(result.name).toBe('feature-x');
			expect(result.isMain).toBe(false);
			expect(mockExecCm).toHaveBeenCalledWith(['branch', 'create', 'feature-x']);
		});

		it('passes comment flag when provided', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			await backend.createBranch('feature-y', 'my comment');
			expect(mockExecCm).toHaveBeenCalledWith(['branch', 'create', 'feature-y', '-c=my comment']);
		});

		it('throws on non-zero exit code', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: 'error', exitCode: 1 });
			await expect(backend.createBranch('bad')).rejects.toThrow('cm branch create failed');
		});
	});

	describe('deleteBranch', () => {
		it('calls cm branch delete with ID as string', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			await backend.deleteBranch(42);
			expect(mockExecCm).toHaveBeenCalledWith(['branch', 'delete', '42']);
		});

		it('throws on non-zero exit code', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: 'error', exitCode: 1 });
			await expect(backend.deleteBranch(99)).rejects.toThrow('cm branch delete failed');
		});
	});

	describe('switchBranch', () => {
		it('calls cm switch with br: prefix', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			await backend.switchBranch('/main/feature');
			expect(mockExecCm).toHaveBeenCalledWith(['switch', 'br:/main/feature']);
		});

		it('throws on non-zero exit code', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: 'error', exitCode: 1 });
			await expect(backend.switchBranch('/bad')).rejects.toThrow('cm switch failed');
		});
	});

	describe('updateWorkspace', () => {
		it('calls cm update and returns file count', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '/src/foo.ts\n/src/bar.ts\nTotal 2 updated\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.updateWorkspace();
			expect(result.updatedFiles).toBe(2);
			expect(result.conflicts).toHaveLength(0);
			expect(mockExecCm).toHaveBeenCalledWith(['update', '--machinereadable']);
		});

		it('reports conflicts from output', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '',
				stderr: 'CONFLICT in /src/foo.ts\nconflict in /src/bar.ts',
				exitCode: 1,
			});

			const result = await backend.updateWorkspace();
			expect(result.conflicts).toHaveLength(2);
			expect(result.updatedFiles).toBe(0);
		});

		it('throws on non-conflict error', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '',
				stderr: 'workspace not found',
				exitCode: 1,
			});

			await expect(backend.updateWorkspace()).rejects.toThrow('cm update failed');
		});

		it('handles empty update (already up to date)', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.updateWorkspace();
			expect(result.updatedFiles).toBe(0);
			expect(result.conflicts).toHaveLength(0);
		});

		// Y3 (0.5.3): when an onProgress callback is supplied, updateWorkspace
		// streams cm's per-file output and fires the callback once per touched
		// path. The buffered path is bypassed in that case.
		it('streams per-file progress when onProgress is supplied', async () => {
			mockExecCmStreaming.mockImplementation(async (_args, onLine) => {
				onLine('STATUS phase=apply');
				onLine('/src/foo.ts');
				onLine('/src/bar.ts');
				onLine('Total 2 updated');
				return { stdout: '/src/foo.ts\n/src/bar.ts\nTotal 2 updated\n', stderr: '', exitCode: 0 };
			});

			const seen: Array<[string, number]> = [];
			const result = await backend.updateWorkspace((path, processed) => {
				seen.push([path, processed]);
			});

			expect(seen).toEqual([
				['/src/foo.ts', 1],
				['/src/bar.ts', 2],
			]);
			expect(result.updatedFiles).toBe(2);
			expect(mockExecCm).not.toHaveBeenCalledWith(expect.arrayContaining(['update']));
		});
	});

	describe('listChangesets', () => {
		it('parses changeset records with parent field', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '@@CS@@42#/main#alice#2026-01-01#41#fix bug\n@@CS@@43#/main#bob#2026-01-02#42#add feature\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.listChangesets(undefined, 50);
			expect(result).toHaveLength(2);
			expect(result[0]).toEqual({
				id: 42, branch: '/main', owner: 'alice',
				date: '2026-01-01', comment: 'fix bug', parent: 41,
			});
			expect(result[1].parent).toBe(42);
		});

		it('falls back to format without parent on error', async () => {
			// First call fails with parent field error
			mockExecCm.mockResolvedValueOnce({
				stdout: '',
				stderr: 'parent field not valid',
				exitCode: 1,
			});
			// Second call succeeds without parent (@@CS@@ marker, comment last)
			mockExecCm.mockResolvedValueOnce({
				stdout: '@@CS@@42#/main#alice#2026-01-01#fix bug\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.listChangesets();
			expect(result).toHaveLength(1);
			expect(result[0].id).toBe(42);
			expect(result[0].parent).toBe(41); // best-guess: id - 1
		});

		it('includes branch filter when provided', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '@@CS@@10#/main/feature#dev#2026-01-01#9#wip\n',
				stderr: '',
				exitCode: 0,
			});

			await backend.listChangesets('/main/feature', 10);
			const args = mockExecCm.mock.calls[0][0];
			expect(args.join(' ')).toContain("where branch='/main/feature'");
			expect(args.join(' ')).toContain('limit 10');
		});

		it('skips malformed records', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '@@CS@@42#/main#alice#2026-01-01#41#fix\n@@CS@@bad#data\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.listChangesets();
			expect(result).toHaveLength(1);
		});
	});

	describe('getChangesetDiff', () => {
		it('parses machinereadable diff output', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'Added /src/new.ts\nChanged /src/old.ts\nDeleted /src/gone.ts\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getChangesetDiff(2, 1);
			expect(result).toHaveLength(3);
			expect(result[0]).toEqual({ path: '/src/new.ts', type: 'added' });
			expect(result[1]).toEqual({ path: '/src/old.ts', type: 'changed' });
			expect(result[2]).toEqual({ path: '/src/gone.ts', type: 'deleted' });
		});

		it('parses pipe-separated {path}|{status} from --format= output', async () => {
			// What `cm diff cs:A cs:B --format={path}|{status}` actually emits:
			// quoted paths when they contain spaces/backslashes, unquoted
			// otherwise. Single-letter status (A/C/D/M).
			mockExecCm.mockResolvedValue({
				stdout: [
					'"__bpscm_integration__\\anchor.txt"|C',
					'src/added.cs|A',
					'"src/some folder/file.cs"|M',
					'src/gone.cs|D',
				].join('\n'),
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getChangesetDiff(2, 1);
			expect(result).toHaveLength(4);
			expect(result[0]).toEqual({ path: '__bpscm_integration__/anchor.txt', type: 'changed' });
			expect(result[1]).toEqual({ path: 'src/added.cs', type: 'added' });
			expect(result[2]).toEqual({ path: 'src/some folder/file.cs', type: 'moved' });
			expect(result[3]).toEqual({ path: 'src/gone.cs', type: 'deleted' });
		});

		it('calls cm diff with --format= and not the obsolete --machinereadable', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'src/foo.cs|C\n',
				stderr: '',
				exitCode: 0,
			});

			await backend.getChangesetDiff(2, 1);

			// The argv shape we send must include the format flag and must
			// NOT include the flag that cm.exe rejects with "Unexpected option".
			const args = mockExecCm.mock.calls[0][0] as string[];
			expect(args).toContain('diff');
			expect(args).toContain('cs:1');
			expect(args).toContain('cs:2');
			expect(args.some(a => a.startsWith('--format='))).toBe(true);
			expect(args).not.toContain('--machinereadable');
		});

		it('parses single-char prefix with quotes', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'A "src/new file.ts"\nC "src/changed.ts"\nD "src/deleted.ts"\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getChangesetDiff(2, 1);
			expect(result).toHaveLength(3);
			expect(result[0]).toEqual({ path: 'src/new file.ts', type: 'added' });
		});

		it('parses move format with two quoted paths', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'M "old\\path\\file.ts" "new\\path\\file.ts"\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getChangesetDiff(2, 1);
			expect(result).toHaveLength(1);
			expect(result[0]).toEqual({ path: 'new/path/file.ts', type: 'moved' });
		});

		it('falls back to cm find revision when cm diff fails', async () => {
			// cm diff --machinereadable fails
			mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: 'error', exitCode: 1 });
			// cm diff (no flag) also fails
			mockExecCm.mockResolvedValueOnce({ stdout: '', stderr: 'error', exitCode: 1 });
			// cm find revision fallback succeeds
			mockExecCm.mockResolvedValueOnce({
				stdout: '/src/foo.ts#added\n/src/bar.ts#changed\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.getChangesetDiff(2, 1);
			expect(result).toHaveLength(2);
			expect(result[0]).toEqual({ path: '/src/foo.ts', type: 'added' });
		});
	});

	describe('unsupported review operations', () => {
		it('addReviewComment throws NotSupportedError', async () => {
			await expect(backend.addReviewComment({
				reviewId: 1, text: 'test',
			})).rejects.toThrow('not supported');
		});
		it('addReviewers throws NotSupportedError', async () => {
			await expect(backend.addReviewers(1, ['user@test.com']))
				.rejects.toThrow('REST API');
		});
		it('removeReviewer throws NotSupportedError', async () => {
			await expect(backend.removeReviewer(1, 'user@test.com'))
				.rejects.toThrow('REST API');
		});
		it('updateReviewerStatus throws NotSupportedError', async () => {
			await expect(backend.updateReviewerStatus(1, 'user@test.com', 'Reviewed'))
				.rejects.toThrow('REST API');
		});
	});

	describe('listCodeReviews', () => {
		it('parses cm find review output into CodeReviewInfo[]', async () => {
			mockExecCm.mockResolvedValue({
				stdout: [
					'43381#Review of changeset 531#Status Reviewed#snoff4@icloud.com#17/02/2026 14:59:28#Changeset#531#theo.muenster@outlook.com',
					'48560#Review of branch /main/Tech/unit-formations#Status Rework required#ioanaraileanu24@yahoo.com#05/03/2026 15:43:26#Branch#id:47235#theo.muenster@outlook.com',
				].join('\n'),
				stderr: '',
				exitCode: 0,
			});

			const reviews = await backend.listCodeReviews();
			expect(reviews).toHaveLength(2);

			expect(reviews[0]).toEqual({
				id: 43381,
				title: 'Review of changeset 531',
				status: 'Reviewed',
				owner: 'snoff4@icloud.com',
				created: '17/02/2026 14:59:28',
				modified: '17/02/2026 14:59:28',
				targetType: 'Changeset',
				targetSpec: '531',
				targetId: 531,
				assignee: 'theo.muenster@outlook.com',
				commentsCount: 0,
				reviewers: [],
			});

			expect(reviews[1]).toEqual({
				id: 48560,
				title: 'Review of branch /main/Tech/unit-formations',
				status: 'Rework required',
				owner: 'ioanaraileanu24@yahoo.com',
				created: '05/03/2026 15:43:26',
				modified: '05/03/2026 15:43:26',
				targetType: 'Branch',
				targetSpec: 'id:47235',
				targetId: 0,
				assignee: 'theo.muenster@outlook.com',
				commentsCount: 0,
				reviewers: [],
			});
		});

		it('applies assignedToMe filter', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			await backend.listCodeReviews('assignedToMe');
			const args = mockExecCm.mock.calls[0][0];
			expect(args.join(' ')).toContain("where assignee = 'me'");
		});

		it('applies createdByMe filter', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			await backend.listCodeReviews('createdByMe');
			const args = mockExecCm.mock.calls[0][0];
			expect(args.join(' ')).toContain("where owner = 'me'");
		});

		it('applies pending filter', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			await backend.listCodeReviews('pending');
			const args = mockExecCm.mock.calls[0][0];
			expect(args.join(' ')).toContain("where status = 'Under review'");
		});

		it('handles empty result', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			const reviews = await backend.listCodeReviews();
			expect(reviews).toEqual([]);
		});

		it('handles review with no assignee', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '100#Some review#Status Under review#owner@test.com#01/01/2026 10:00:00#Changeset#42#\n',
				stderr: '',
				exitCode: 0,
			});

			const reviews = await backend.listCodeReviews();
			expect(reviews).toHaveLength(1);
			expect(reviews[0].assignee).toBeUndefined();
		});

		it('throws on cm failure', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: 'error', exitCode: 1 });

			await expect(backend.listCodeReviews()).rejects.toThrow('cm find review failed');
		});
	});

	describe('createCodeReview', () => {
		it('creates review for a changeset', async () => {
			// First call: cm codereview create returns new ID
			mockExecCm.mockResolvedValueOnce({
				stdout: '99001\n',
				stderr: '',
				exitCode: 0,
			});
			// Second call: getCodeReview fetches the created review
			mockExecCm.mockResolvedValueOnce({
				stdout: '99001#My review#Status Under review#me@test.com#01/01/2026 10:00:00#Changeset#100#\n',
				stderr: '',
				exitCode: 0,
			});

			const review = await backend.createCodeReview({
				title: 'My review',
				targetType: 'Changeset',
				targetId: 100,
			});
			expect(review.id).toBe(99001);
			expect(review.title).toBe('My review');

			const createArgs = mockExecCm.mock.calls[0][0];
			expect(createArgs).toContain('cs:100');
			expect(createArgs).toContain('My review');
		});

		it('creates review for a branch with spec', async () => {
			mockExecCm.mockResolvedValueOnce({
				stdout: '99002\n',
				stderr: '',
				exitCode: 0,
			});
			mockExecCm.mockResolvedValueOnce({
				stdout: '99002#Branch review#Status Under review#me@test.com#01/01/2026 10:00:00#Branch#/main/feature#\n',
				stderr: '',
				exitCode: 0,
			});

			await backend.createCodeReview({
				title: 'Branch review',
				targetType: 'Branch',
				targetId: 0,
				targetSpec: '/main/feature',
			});

			const createArgs = mockExecCm.mock.calls[0][0];
			expect(createArgs).toContain('br:/main/feature');
		});

		it('passes --assignee when reviewers provided', async () => {
			mockExecCm.mockResolvedValueOnce({
				stdout: '99003\n',
				stderr: '',
				exitCode: 0,
			});
			mockExecCm.mockResolvedValueOnce({
				stdout: '99003#Review#Status Under review#me@test.com#01/01/2026 10:00:00#Changeset#50#bob@test.com\n',
				stderr: '',
				exitCode: 0,
			});

			await backend.createCodeReview({
				title: 'Review',
				targetType: 'Changeset',
				targetId: 50,
				reviewers: ['bob@test.com'],
			});

			const createArgs = mockExecCm.mock.calls[0][0];
			expect(createArgs).toContain('--assignee=bob@test.com');
		});

		it('throws on cm failure', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '',
				stderr: 'something went wrong',
				exitCode: 1,
			});

			await expect(backend.createCodeReview({
				title: 'Bad review',
				targetType: 'Changeset',
				targetId: 1,
			})).rejects.toThrow('cm codereview create failed');
		});
	});

	describe('getCodeReview', () => {
		it('returns single review by ID', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '43381#Review of changeset 531#Status Reviewed#snoff4@icloud.com#17/02/2026 14:59:28#Changeset#531#theo.muenster@outlook.com\n',
				stderr: '',
				exitCode: 0,
			});

			const review = await backend.getCodeReview(43381);
			expect(review.id).toBe(43381);
			expect(review.title).toBe('Review of changeset 531');
			const args = mockExecCm.mock.calls[0][0];
			expect(args).toContain('where id=43381');
		});

		it('throws if review not found', async () => {
			mockExecCm.mockResolvedValue({
				stdout: '',
				stderr: '',
				exitCode: 0,
			});

			await expect(backend.getCodeReview(99999)).rejects.toThrow('Code review 99999 not found');
		});
	});

	describe('deleteCodeReview', () => {
		it('calls cm codereview -d with ID', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			await backend.deleteCodeReview(43381);
			expect(mockExecCm).toHaveBeenCalledWith(['codereview', '-d', '43381']);
		});

		it('throws on failure', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: 'not found', exitCode: 1 });

			await expect(backend.deleteCodeReview(99999)).rejects.toThrow('cm codereview delete failed');
		});
	});

	describe('updateCodeReviewStatus', () => {
		it('calls cm codereview -e with status', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			await backend.updateCodeReviewStatus(43381, 'Reviewed' as any);
			const args = mockExecCm.mock.calls[0][0];
			expect(args).toEqual(['codereview', '-e', '43381', '--status=Reviewed']);
		});

		it('handles "Rework required" status', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

			await backend.updateCodeReviewStatus(43381, 'Rework required' as any);
			const args = mockExecCm.mock.calls[0][0];
			expect(args).toContain('--status=Rework required');
		});

		it('throws on failure', async () => {
			mockExecCm.mockResolvedValue({ stdout: '', stderr: 'error', exitCode: 1 });

			await expect(backend.updateCodeReviewStatus(43381, 'Reviewed' as any)).rejects.toThrow('cm codereview edit failed');
		});
	});

	describe('getReviewComments', () => {
		it('throws NotSupportedError (review comments require REST API)', async () => {
			await expect(backend.getReviewComments(43381)).rejects.toThrow('not supported');
		});
	});

	describe('getReviewers', () => {
		it('throws NotSupportedError (reviewers require REST API)', async () => {
			await expect(backend.getReviewers(43381)).rejects.toThrow('not supported');
		});
	});

	describe('lock methods (CLI)', () => {
		it('listLockRules throws NotSupportedError', async () => {
			await expect(backend.listLockRules()).rejects.toThrow('not supported');
		});

		it('createLockRule throws NotSupportedError', async () => {
			const rule = { name: 'x', rules: '*.x', targetBranch: '', excludedBranches: [], destinationBranches: [] };
			await expect(backend.createLockRule(rule)).rejects.toThrow('not supported');
		});

		it('deleteLockRules throws NotSupportedError', async () => {
			await expect(backend.deleteLockRules()).rejects.toThrow('not supported');
		});

		it('deleteLockRulesForRepo throws NotSupportedError', async () => {
			await expect(backend.deleteLockRulesForRepo()).rejects.toThrow('not supported');
		});

		it('releaseLocks throws NotSupportedError', async () => {
			await expect(backend.releaseLocks([1], 'Release')).rejects.toThrow('not supported');
		});

		// P5 (0.5.3) — listLocks is CLI-implemented (REST has no GET endpoint).
		// Verifies the formatted parse path and the empty/error fallback.
		it('listLocks parses --format output into LockInfo[]', async () => {
			mockExecCm.mockResolvedValueOnce({
				stdout: [
					'14|br:/main|lior|2025-04-05T14:12:00|Assets/Foo.png|Locked',
					'15|br:/main/feature|alice|2025-04-06T09:00:00|Assets/Bar.psd|Retained',
				].join('\n'),
				stderr: '',
				exitCode: 0,
			});

			const locks = await backend.listLocks();
			expect(locks).toHaveLength(2);
			expect(locks[0]).toMatchObject({
				itemId: 14,
				name: 'Assets/Foo.png',
				owner: 'lior',
				branch: 'br:/main',
				status: 'Locked',
			});
			expect(locks[1].status).toBe('Retained');
		});

		it('listLocks returns [] when cm lock list fails or is unsupported', async () => {
			// Both invocations (formatted + bare) fail — listLocks should not throw.
			mockExecCm.mockRejectedValue(new Error('Unknown command "lock"'));
			const locks = await backend.listLocks();
			expect(locks).toEqual([]);
		});

		it('lock NotSupportedError includes backend name', async () => {
			try {
				await backend.listLockRules();
			} catch (err: any) {
				expect(err.name).toBe('NotSupportedError');
				expect(err.message).toContain('cm CLI');
			}
		});
	});

	describe('resolveRevisionPaths', () => {
		it('resolves multiple revision IDs to file paths in one call', async () => {
			mockExecCm.mockResolvedValue({
				stdout: [
					'C:\\proj\\Assets\\Scripts\\Foo.cs#42939',
					'C:\\proj\\Assets\\Scripts\\Bar.cs#42940',
				].join('\n'),
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.resolveRevisionPaths([42939, 42940]);

			expect(mockExecCm).toHaveBeenCalledWith([
				'find', 'revision',
				'where id=42939 or id=42940',
				'--format={item}#{id}',
				'--nototal',
			]);
			expect(result.get(42939)).toBe('C:\\proj\\Assets\\Scripts\\Foo.cs');
			expect(result.get(42940)).toBe('C:\\proj\\Assets\\Scripts\\Bar.cs');
		});

		it('returns empty map for empty input', async () => {
			const result = await backend.resolveRevisionPaths([]);
			expect(result.size).toBe(0);
			expect(mockExecCm).not.toHaveBeenCalled();
		});

		it('handles single revision ID', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'C:\\proj\\Assets\\Scripts\\Foo.cs#42939\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await backend.resolveRevisionPaths([42939]);

			expect(mockExecCm).toHaveBeenCalledWith([
				'find', 'revision',
				'where id=42939',
				'--format={item}#{id}',
				'--nototal',
			]);
			expect(result.get(42939)).toBe('C:\\proj\\Assets\\Scripts\\Foo.cs');
		});

		it('chunks large revision lists into multiple calls', async () => {
			const ids = Array.from({ length: 60 }, (_, i) => i + 1);
			mockExecCm
				.mockResolvedValueOnce({ stdout: ids.slice(0, 50).map(id => `C:\\f${id}.cs#${id}`).join('\n'), stderr: '', exitCode: 0 })
				.mockResolvedValueOnce({ stdout: ids.slice(50).map(id => `C:\\f${id}.cs#${id}`).join('\n'), stderr: '', exitCode: 0 });

			const result = await backend.resolveRevisionPaths(ids);

			expect(mockExecCm).toHaveBeenCalledTimes(2);
			expect(result.size).toBe(60);
		});
	});
});
