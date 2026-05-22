/**
 * Tests for CliBackend.checkMergeAllowed and CliBackend.executeMerge.
 *
 * These mock `_execCm` (the private wrapper around execCm/execCmWithContext)
 * via the standard module-level mock pattern used elsewhere in this suite.
 * They drive the new merge code path with canned `cm merge --machinereadable`
 * output to verify F1+F2 behavior without spinning up a real workspace.
 *
 * The companion fixture-based parser tests (`mergeParser.test.ts`) lock the
 * parser contract; these tests lock the BACKEND contract: argv shape, error
 * surfacing, and strategy → --automaticresolution mapping.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/core/cmCli', () => ({
	execCm: vi.fn(),
	execCmToFile: vi.fn(),
	execCmWithContext: vi.fn(),
	execCmToFileWithContext: vi.fn(),
	getCmWorkspaceRoot: vi.fn(() => undefined),
}));

import { CliBackend } from '../../../src/core/backendCli';
import { execCm } from '../../../src/core/cmCli';

const mockExecCm = vi.mocked(execCm);

describe('CliBackend.checkMergeAllowed', () => {
	let backend: CliBackend;

	beforeEach(() => {
		vi.clearAllMocks();
		backend = new CliBackend();
	});

	it('invokes `cm merge <src> --to=<dst>` WITHOUT --merge (preview form)', async () => {
		mockExecCm.mockResolvedValue({
			stdout: 'APPLY|ADD|/foo.txt\\n',
			stderr: '',
			exitCode: 0,
		});

		await backend.checkMergeAllowed('br:/main', 'br:/feat');

		// Confirm the argv shape: ['merge', '<src>', '--to=<dst>'] — no --merge.
		expect(mockExecCm).toHaveBeenCalled();
		const argv = mockExecCm.mock.calls[0]![0];
		expect(argv).toContain('merge');
		expect(argv).toContain('br:/main');
		expect(argv).toContain('--to=br:/feat');
		expect(argv).not.toContain('--merge');
		// And no fictional --preview flag (F1 root cause).
		expect(argv).not.toContain('--preview');
	});

	it('returns canMerge=true for a clean preview', async () => {
		mockExecCm.mockResolvedValue({
			stdout: 'APPLY|ADD|/foo.txt\\n',
			stderr: '',
			exitCode: 0,
		});

		const report = await backend.checkMergeAllowed('br:/main', 'br:/feat');
		expect(report.canMerge).toBe(true);
		expect(report.conflicts).toHaveLength(0);
	});

	it('returns structured conflicts when FILE_CONFLICT is present', async () => {
		mockExecCm.mockResolvedValue({
			stdout: 'FILE_CONFLICT|/path/foo.cs|10|20|30|5\\n',
			stderr: '',
			exitCode: 0,
		});

		const report = await backend.checkMergeAllowed('br:/main', 'br:/feat');
		expect(report.canMerge).toBe(false);
		expect(report.conflicts).toHaveLength(1);
		expect(report.conflicts[0]).toMatchObject({
			path: '/path/foo.cs',
			baseRevSpec: 'cs:10',
			srcRevSpec: 'cs:20',
			dstRevSpec: 'cs:30',
			conflictIndex: 5,
			resolution: 'unresolved',
		});
	});

	it('throws (not returns help-text-as-conflicts) on usage-banner output (F1)', async () => {
		mockExecCm.mockResolvedValue({
			stdout: '',
			stderr: 'merge: Unexpected option --preview\nUsage:\n    cm merge ...\n',
			exitCode: 1,
		});

		await expect(backend.checkMergeAllowed('br:/main', 'br:/feat')).rejects.toThrow(/preview failed/);
	});

	it('does not return arbitrary garbage as conflicts when cm fails', async () => {
		mockExecCm.mockResolvedValue({
			stdout: 'random error blob\nwith conflict word in it but no real conflict line',
			stderr: 'something went wrong',
			exitCode: 2,
		});

		const report = await backend.checkMergeAllowed('br:/main', 'br:/feat');
		// No FILE_CONFLICT line → no structured conflict — even though stdout contains the word "conflict".
		expect(report.conflicts).toHaveLength(0);
		// Should still surface a message field from the error.
		expect(report.message).toBeTruthy();
	});
});

describe('CliBackend.executeMerge', () => {
	let backend: CliBackend;

	beforeEach(() => {
		vi.clearAllMocks();
		backend = new CliBackend();
	});

	it('invokes `cm merge <src> --to=<dst> --merge` for keepSource execute', async () => {
		// keepSource skips the preview-first guard, so the first cm call IS the execute.
		mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

		await backend.executeMerge('br:/main', 'br:/feat', undefined, 'keepSource');

		const argv = mockExecCm.mock.calls[0]![0];
		expect(argv).toContain('merge');
		expect(argv).toContain('--merge');
	});

	it('threeWayAuto runs preview first, executes only if clean', async () => {
		// First call: preview returns conflict → execute must NOT happen.
		mockExecCm.mockResolvedValueOnce({
			stdout: 'FILE_CONFLICT|/foo.cs|10|20|30|5\\n',
			stderr: '', exitCode: 0,
		});
		const result = await backend.executeMerge('br:/main', 'br:/feat', undefined, 'threeWayAuto');
		expect(mockExecCm).toHaveBeenCalledTimes(1);  // preview only
		expect(result.changesetId).toBe(0);
		expect(result.conflicts).toHaveLength(1);
	});

	it('threeWayAuto with clean preview proceeds to execute', async () => {
		mockExecCm
			.mockResolvedValueOnce({ stdout: 'APPLY|ADD|/new.txt\\n', stderr: '', exitCode: 0 })
			.mockResolvedValueOnce({ stdout: 'DO_COPIED|c:\\ws\\new.txt\\n', stderr: '', exitCode: 0 });
		await backend.executeMerge('br:/main', 'br:/feat', undefined, 'threeWayAuto');
		expect(mockExecCm).toHaveBeenCalledTimes(2);
		expect(mockExecCm.mock.calls[1]![0]).toContain('--merge');
	});

	it('maps strategy=keepSource → --keepsource flag (text-conflict resolution)', async () => {
		mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
		await backend.executeMerge('br:/main', 'br:/feat', undefined, 'keepSource');
		const argv = mockExecCm.mock.calls[0]![0];
		expect(argv).toContain('--keepsource');
		// Sanity: must NOT use --automaticresolution=src (that flag is for
		// directory conflicts only and caused real hangs in C2 development).
		expect(argv.find((a: string) => a.startsWith('--automaticresolution='))).toBeUndefined();
	});

	it('maps strategy=keepDestination → --keepdestination flag', async () => {
		mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
		await backend.executeMerge('br:/main', 'br:/feat', undefined, 'keepDestination');
		const argv = mockExecCm.mock.calls[0]![0];
		expect(argv).toContain('--keepdestination');
	});

	it('manual strategy runs preview first; refuses to execute when conflicts exist', async () => {
		// First call: preview returns FILE_CONFLICT. Second call (execute) must NOT happen.
		mockExecCm.mockResolvedValueOnce({
			stdout: 'FILE_CONFLICT|/foo.cs|10|20|30|5\\n',
			stderr: '', exitCode: 0,
		});
		const result = await backend.executeMerge('br:/main', 'br:/feat', undefined, 'manual');

		expect(mockExecCm).toHaveBeenCalledTimes(1);  // preview only, no execute
		expect(result.changesetId).toBe(0);
		expect(result.conflicts).toHaveLength(1);
		expect(result.conflicts[0].path).toBe('/foo.cs');
	});

	it('manual strategy proceeds with execute when preview is clean', async () => {
		// First call: clean preview. Second call: real execute.
		mockExecCm
			.mockResolvedValueOnce({ stdout: 'APPLY|ADD|/new.txt\\n', stderr: '', exitCode: 0 })
			.mockResolvedValueOnce({ stdout: 'DO_COPIED|c:\\ws\\new.txt\\n', stderr: '', exitCode: 0 });

		await backend.executeMerge('br:/main', 'br:/feat', undefined, 'manual');
		expect(mockExecCm).toHaveBeenCalledTimes(2);
		// Second call is the real execute — must include --merge.
		expect(mockExecCm.mock.calls[1]![0]).toContain('--merge');
	});

	it('default strategy threeWayAuto (clean preview) passes no resolution flag on execute', async () => {
		mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
		await backend.executeMerge('br:/main', 'br:/feat');
		// Preview is call[0]; execute is call[1].
		expect(mockExecCm.mock.calls.length).toBeGreaterThanOrEqual(2);
		const executeArgv = mockExecCm.mock.calls[1]![0];
		expect(executeArgv).not.toContain('--keepsource');
		expect(executeArgv).not.toContain('--keepdestination');
		expect(executeArgv.find((a: string) => a.startsWith('--automaticresolution='))).toBeUndefined();
	});

	it('includes the comment as -c=<msg> on the execute call', async () => {
		mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
		// keepSource skips preview → first (and only) call is the execute.
		await backend.executeMerge('br:/main', 'br:/feat', 'my merge comment', 'keepSource');
		const argv = mockExecCm.mock.calls[0]![0];
		expect(argv).toContain('-c=my merge comment');
	});

	it('surfaces auto-resolved conflicts in result.autoResolved (F2, keepSource)', async () => {
		// Real captured scenario from merge-to mode with --keepsource: cm
		// emits FILE_CONFLICT + CHANGESET line. Pre-C2 the wrapper grepped
		// stdout for the word "conflict" only on non-zero exits, so this
		// silently returned conflicts:[]. Post-C2 the parser walks every
		// FILE_CONFLICT regardless of exit code.
		const stdout = [
			'FILE_CONFLICT|/path/foo.cs|10|20|30|5\\n',
			'CHANGESET|cs:42@/main/feat@repo@srv\\n',
		].join('\n');
		mockExecCm.mockResolvedValue({ stdout, stderr: '', exitCode: 0 });

		const result = await backend.executeMerge('br:/main', 'br:/feat', undefined, 'keepSource');
		expect(result.conflicts).toHaveLength(0);
		expect(result.autoResolved).toHaveLength(1);
		expect(result.autoResolved[0].path).toBe('/path/foo.cs');
		expect(result.autoResolved[0].resolution).toBe('source');
		expect(result.changesetId).toBe(42);
	});

	it('populates mergedPaths with every touched file (F2, keepSource)', async () => {
		const stdout = [
			'APPLY|ADD|/new.txt\\n',
			'FILE_CONFLICT|/anchor.txt|10|20|30|1\\n',
			'CHANGESET|cs:50@/main/feat@repo@srv\\n',
		].join('\n');
		mockExecCm.mockResolvedValue({ stdout, stderr: '', exitCode: 0 });

		const result = await backend.executeMerge('br:/main', 'br:/feat', undefined, 'keepSource');
		// APPLY|ADD adds /new.txt, FILE_CONFLICT adds /anchor.txt — both touched.
		expect(result.mergedPaths.length).toBeGreaterThanOrEqual(2);
		expect(result.mergedPaths).toContain('/anchor.txt');
	});

	it('throws on usage-banner output (F1 — does not return help text)', async () => {
		mockExecCm.mockResolvedValue({
			stdout: '',
			stderr: 'Usage:\n    cm merge ...',
			exitCode: 1,
		});
		// Use keepSource to skip preview-first and hit the parser directly.
		await expect(backend.executeMerge('br:/main', 'br:/feat', undefined, 'keepSource')).rejects.toThrow(/merge failed/);
	});

	it('throws on cm exit != 0 with empty parseable content', async () => {
		mockExecCm.mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });
		await expect(backend.executeMerge('br:/main', 'br:/feat', undefined, 'keepSource')).rejects.toThrow(/failed/);
	});

	// 0.5.2: F7 + F13 logic was migrated from the MCP handler into
	// backend.executeMerge so VS Code commands get the same warnings.

	it('attaches unityReimportWarning to MergeResult when .cs paths are touched (F7)', async () => {
		const stdout = [
			'APPLY|ADD|/src/Player.cs\\n',
			'CHANGESET|cs:50@/main/feat@repo@srv\\n',
		].join('\n');
		mockExecCm.mockResolvedValue({ stdout, stderr: '', exitCode: 0 });

		const result = await backend.executeMerge('br:/main', 'br:/feat', undefined, 'keepSource');
		expect(result.unityReimportWarning).toBeDefined();
		expect(result.unityReimportWarning).toContain('Unity reimport');
	});

	it('does NOT attach unityReimportWarning when no reimport-triggering files (F7)', async () => {
		const stdout = [
			'APPLY|ADD|/docs/readme.md\\n',
			'CHANGESET|cs:51@/main/feat@repo@srv\\n',
		].join('\n');
		mockExecCm.mockResolvedValue({ stdout, stderr: '', exitCode: 0 });

		const result = await backend.executeMerge('br:/main', 'br:/feat', undefined, 'keepSource');
		expect(result.unityReimportWarning).toBeUndefined();
	});

	it('attaches protectedPathsViolations when a deletion matches the glob (F13 warn)', async () => {
		// Two cm calls expected: the preview (because protectedPaths is set)
		// and the execute. Mock both.
		const previewStdout = 'APPLY|DEL|/docs/old.md\\n';
		const executeStdout = 'APPLY|DEL|/docs/old.md\\nCHANGESET|cs:60@/main/feat@repo@srv\\n';
		mockExecCm
			.mockResolvedValueOnce({ stdout: previewStdout, stderr: '', exitCode: 0 })
			.mockResolvedValueOnce({ stdout: executeStdout, stderr: '', exitCode: 0 });

		const result = await backend.executeMerge(
			'br:/main', 'br:/feat', undefined, 'keepSource',
			{ protectedPaths: ['docs/**'], protectedPathsAction: 'warn' },
		);
		expect(result.aborted).toBeUndefined();
		expect(result.protectedPathsViolations).toEqual(['/docs/old.md']);
	});

	it('aborts before execute when protectedPathsAction="abort" hits (F13 abort)', async () => {
		mockExecCm.mockResolvedValueOnce({
			stdout: 'APPLY|DEL|/docs/api.md\\n',
			stderr: '', exitCode: 0,
		});

		const result = await backend.executeMerge(
			'br:/main', 'br:/feat', undefined, 'keepSource',
			{ protectedPaths: ['docs/**'], protectedPathsAction: 'abort' },
		);
		expect(result.aborted).toBe(true);
		expect(result.abortReason).toContain('protectedPaths');
		expect(result.changesetId).toBe(0);
		expect(result.protectedPathsViolations).toEqual(['/docs/api.md']);
		// Only the preview call should have happened — no execute.
		expect(mockExecCm).toHaveBeenCalledTimes(1);
	});

	// D1 / F23 (0.7.0): post-merge workspace-base advance.
	//
	// When a merge commits a new changeset on the branch the workspace is
	// currently on, `executeMerge` follows up with `cm update` so the next
	// checkin doesn't throw MERGE_NEEDED. These tests pin the three
	// terminal states (`advanced`, `hybrid-needs-update`, `not-applicable`)
	// + the underlying cm call sequence.
	describe('post-merge workspace-base advance (F23)', () => {
		const MERGE_STDOUT = [
			'APPLY|ADD|/new.txt',
			'CHANGESET|cs:42@/main/feat@repo@srv',
		].join('\n');

		it('reports workspaceState=advanced when cm update lands the new base', async () => {
			// Stateful mock: cm wi reports cs:40 (pre-merge base) until cm
			// update fires; then flips to cs:42 (the new merge base). This
			// mirrors the real cm flow — getCurrentChangesetId before update
			// must not match the merge target, otherwise the wrapper takes
			// the "already advanced" early-return and never calls update.
			let updateRan = false;
			mockExecCm.mockImplementation(async (argv: string[]) => {
				if (argv[0] === 'merge') {
					return { stdout: MERGE_STDOUT, stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'wi') {
					const cs = updateRan ? 42 : 40;
					return { stdout: `CS ${cs} br:/main/feat\n`, stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'find' && argv[1] === 'changeset') {
					return { stdout: '/main/feat\n', stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'update') {
					updateRan = true;
					return { stdout: '', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 0 };
			});

			const result = await backend.executeMerge('/main', '/main/feat', undefined, 'keepSource');
			expect(result.changesetId).toBe(42);
			expect(result.workspaceState).toBe('advanced');
			expect(result.workspaceStateWarning).toBeUndefined();
			// Verify the wrapper actually issued a cm update call.
			const updateCall = mockExecCm.mock.calls.find((c) => c[0][0] === 'update');
			expect(updateCall, 'expected at least one cm update call').toBeDefined();
		});

		it('reports workspaceState=hybrid-needs-update + warning when cm update returns clean but base stays put', async () => {
			// Simulate the pass-4 scenario: merge commits cs:42, but the
			// workspace base stubbornly reports cs:40 even after both
			// `cm update .` and `cm update . -c=42`.
			mockExecCm.mockImplementation(async (argv: string[]) => {
				if (argv[0] === 'merge') {
					return { stdout: MERGE_STDOUT, stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'wi') {
					return { stdout: 'CS 40 br:/main/feat\n', stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'find' && argv[1] === 'changeset') {
					return { stdout: '/main/feat\n', stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'update') {
					return { stdout: '', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 0 };
			});

			const result = await backend.executeMerge('/main', '/main/feat', undefined, 'keepSource');
			expect(result.workspaceState).toBe('hybrid-needs-update');
			expect(result.workspaceStateWarning).toContain('cs:42');
			expect(result.workspaceStateWarning).toContain('MERGE_NEEDED');
			// Should have attempted both the bare update and the -c=42 fallback.
			const updateCalls = mockExecCm.mock.calls.filter((c) => c[0][0] === 'update');
			expect(updateCalls.length).toBeGreaterThanOrEqual(2);
			expect(updateCalls.some((c) => c[0].some((a: string) => a.startsWith('-c=')))).toBe(true);
		});

		it('reports workspaceState=not-applicable when the workspace is on a different branch', async () => {
			mockExecCm.mockImplementation(async (argv: string[]) => {
				if (argv[0] === 'merge') {
					return { stdout: MERGE_STDOUT, stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'wi') {
					return { stdout: 'CS 99 br:/main/other-branch\n', stderr: '', exitCode: 0 };
				}
				if (argv[0] === 'find' && argv[1] === 'changeset') {
					// Workspace is on /main/other-branch, not the merge target.
					return { stdout: '/main/other-branch\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 0 };
			});

			const result = await backend.executeMerge('/main', '/main/feat', undefined, 'keepSource');
			expect(result.workspaceState).toBe('not-applicable');
			expect(result.workspaceStateWarning).toBeUndefined();
			// Must NOT have run cm update — the workspace isn't on the merge target.
			expect(mockExecCm.mock.calls.find((c) => c[0][0] === 'update')).toBeUndefined();
		});

		it('skips the advance entirely when no changeset was created (changesetId=0)', async () => {
			// Workspace-merge mode: DO_* events, no CHANGESET line, so
			// changesetId stays 0. Advance must not run.
			mockExecCm.mockImplementation(async (argv: string[]) => {
				if (argv[0] === 'merge') {
					return { stdout: 'DO_COPIED|c:\\ws\\new.txt\n', stderr: '', exitCode: 0 };
				}
				return { stdout: '', stderr: '', exitCode: 0 };
			});

			const result = await backend.executeMerge('/main', '/main/feat', undefined, 'keepSource');
			expect(result.changesetId).toBe(0);
			expect(result.workspaceState).toBeUndefined();
			expect(mockExecCm.mock.calls.find((c) => c[0][0] === 'update')).toBeUndefined();
		});
	});

	// F24 (D3, 0.7.0): wholesale-take warning + per-entry discardedSideHasDelta.
	// keepSource/keepDestination silently drops the OTHER side's edits — pre-fix
	// the autoResolved shape didn't surface that, so a caller could mistake
	// it for a hunk-level integration.
	describe('F24 — discardedSideHasDelta + discardedSideWarning', () => {
		it('tags each keepSource autoResolved entry with discardedSideHasDelta=true', async () => {
			const stdout = [
				'FILE_CONFLICT|/UCC.cs|10|20|30|1',
				'FILE_CONFLICT|/EAI.cs|10|22|30|2',
				'CHANGESET|cs:99@/main/feat@repo@srv',
			].join('\n');
			mockExecCm.mockResolvedValue({ stdout, stderr: '', exitCode: 0 });

			const result = await backend.executeMerge('/main', '/main/feat', undefined, 'keepSource');
			expect(result.autoResolved).toHaveLength(2);
			for (const entry of result.autoResolved) {
				expect(entry.discardedSideHasDelta).toBe(true);
			}
			expect(result.discardedSideWarning).toContain('2 file(s)');
			expect(result.discardedSideWarning).toContain('destination-side');
			expect(result.discardedSideWarning).toContain('against: \'mergeDst\'');
		});

		it('uses source-side wording for keepDestination', async () => {
			const stdout = [
				'FILE_CONFLICT|/foo.cs|10|20|30|1',
				'CHANGESET|cs:99@/main/feat@repo@srv',
			].join('\n');
			mockExecCm.mockResolvedValue({ stdout, stderr: '', exitCode: 0 });

			const result = await backend.executeMerge('/main', '/main/feat', undefined, 'keepDestination');
			expect(result.discardedSideWarning).toContain('source-side');
			expect(result.discardedSideWarning).toContain('against: \'mergeSrc\'');
		});

		it('does NOT emit the warning when threeWayAuto cleanly auto-resolved (no wholesale-take)', async () => {
			// threeWayAuto runs preview first; if there are conflicts it
			// refuses to execute. To hit the no-conflict path we need a
			// clean preview followed by a successful execute that produced
			// no FILE_CONFLICT lines.
			mockExecCm
				.mockResolvedValueOnce({ stdout: 'APPLY|ADD|/x.txt\n', stderr: '', exitCode: 0 })
				.mockResolvedValueOnce({
					stdout: 'CHANGESET|cs:50@/main/feat@repo@srv\n',
					stderr: '', exitCode: 0,
				});

			const result = await backend.executeMerge('/main', '/main/feat', undefined, 'threeWayAuto');
			expect(result.autoResolved).toHaveLength(0);
			expect(result.discardedSideWarning).toBeUndefined();
		});

		it('omits the warning when keepSource produced no conflicts (nothing to discard)', async () => {
			mockExecCm.mockResolvedValue({
				stdout: 'CHANGESET|cs:60@/main/feat@repo@srv\n',
				stderr: '', exitCode: 0,
			});
			const result = await backend.executeMerge('/main', '/main/feat', undefined, 'keepSource');
			expect(result.autoResolved).toHaveLength(0);
			expect(result.discardedSideWarning).toBeUndefined();
		});
	});
});
