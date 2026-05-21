/**
 * Integration tests for the F1+F2 merge correctness fixes.
 *
 * These are the regression guard for the 2026-05-21 BLOCKER reports:
 *   - F1: cm merge preview returned cm's usage banner as conflicts.
 *   - F2: cm merge execute silently dropped FILE_CONFLICTs that were
 *         auto-resolved with destination-bias, losing user code.
 *
 * Strategy:
 *   - Each test creates a pair of scratch branches off /main with diverging
 *     content, then runs checkMergeAllowed / executeMerge between them.
 *   - We NEVER merge directly into /main, so the workspace's main branch
 *     stays clean. The throwaway branches are deleted in afterEach via
 *     `cm branch delete --delete-changesets`.
 *   - When executeMerge is exercised, we use mergeStrategy='manual' so cm
 *     reports the conflicts but doesn't commit. Workspace state is then
 *     reverted via undocheckout in afterEach.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { createIntegrationFixture, ensureFixturesRoot, IntegrationFixture } from './fixture';

describe('cm merge (integration) — F1+F2 regression guards', () => {
	let fx: IntegrationFixture;
	const scratchBranches: string[] = [];

	beforeAll(async () => {
		await ensureFixturesRoot();
	});

	beforeEach(async () => {
		fx = await createIntegrationFixture();
	});

	afterEach(async () => {
		if (!fx) return;

		// Always end on /main so the next test starts from a known branch.
		try {
			await fx.rawCm(['switch', 'br:/main']);
		} catch { /* best-effort */ }

		// Undo any in-flight merge state (CO/CP records left in workspace).
		try {
			const status = await fx.backend.getStatus(true);
			const inFlight = status.changes
				.filter(c => c.changeType !== 'private')
				.map(c => c.path);
			if (inFlight.length > 0) {
				await fx.backend.undoCheckout(inFlight).catch(() => { /* best-effort */ });
			}
		} catch { /* ignore */ }

		// Delete scratch branches in REVERSE creation order. Tests typically
		// create src first then dst; the executeMerge call leaves a merge-link
		// changeset on dst that references src, so dst must be deleted before
		// src. Reverse iteration handles the common case; a second pass picks
		// up any leftovers from unusual creation orders.
		const branches = scratchBranches.splice(0).reverse();
		for (const br of branches) {
			await fx.rawCm(['branch', 'delete', br, '--delete-changesets']).catch(() => { /* best-effort */ });
		}
		// Second pass in case the first attempt left mergelink-bound branches.
		const stillThere = (await fx.rawCm(['find', 'branch', '--format={name}', '--nototal'])).stdout;
		for (const br of branches) {
			const name = br.replace(/^br:/, '');
			if (stillThere.includes(name)) {
				await fx.rawCm(['branch', 'delete', br, '--delete-changesets']).catch(() => { /* best-effort */ });
			}
		}

		await fx.cleanup();
	});

	/** Create a scratch branch off /main, track it for cleanup, return its full spec. */
	async function makeScratchBranch(label: string): Promise<string> {
		const name = `bpscm-c2-${label}-${Date.now().toString(36)}`;
		const spec = `br:/main/${name}`;
		const result = await fx.rawCm(['branch', 'create', `/main/${name}`]);
		if (result.exitCode !== 0) {
			throw new Error(`branch create failed: ${result.stderr || result.stdout}`);
		}
		scratchBranches.push(spec);
		return spec;
	}

	/** Switch to a branch and write a file there, then commit it. */
	async function commitFile(branchSpec: string, relPath: string, content: string, comment: string): Promise<void> {
		await fx.rawCm(['switch', branchSpec]);
		const abs = join(fx.workspaceRoot, relPath);
		writeFileSync(abs, content);
		const isNew = (await fx.backend.getStatus(true)).changes.find(c => c.path === relPath)?.changeType === 'private';
		if (isNew) {
			await fx.backend.addToSourceControl([relPath]);
		}
		await fx.backend.checkin([relPath], comment);
	}

	// ── F1: usage-banner rejection ─────────────────────────────────────

	it('F1: cm error messages land in report.message, not in conflicts[]', async () => {
		// Asking to merge from a non-existent branch is the closest realistic
		// equivalent of the F1 scenario without tampering with cm's argv parsing.
		// cm errors with a "branch not found" message — pre-C2 the grep-on-stderr
		// would have stuffed that error line into conflicts[] as a string.
		// Post-C2 the parser ignores non-FILE_CONFLICT lines and surfaces the
		// error verbatim in `message` while leaving conflicts[] structured-empty.
		const report = await fx.backend.checkMergeAllowed(
			'br:/main/this-branch-does-not-exist',
			'br:/main',
		);
		expect(report.conflicts).toEqual([]);
		expect(report.message).toMatch(/can't be found|not found|does not exist/i);
	});

	// ── Clean merge — preview ──────────────────────────────────────────

	it('checkMergeAllowed returns canMerge=true for non-conflicting changes', async () => {
		const src = await makeScratchBranch('clean-preview');
		// Add a new file on src — never touched on /main, so it merges cleanly.
		const newFileRel = `${fx.scratchDir}/added-only-on-src.txt`;
		await commitFile(src, newFileRel, 'src-side content\n', 'clean: add file');

		await fx.rawCm(['switch', 'br:/main']);
		const report = await fx.backend.checkMergeAllowed(src, 'br:/main');
		expect(report.canMerge).toBe(true);
		expect(report.conflicts).toHaveLength(0);
	});

	// ── Conflict on anchor.txt — preview ───────────────────────────────

	it('checkMergeAllowed surfaces FILE_CONFLICT on diverging anchor edits', async () => {
		const src = await makeScratchBranch('conflict-preview-src');
		const dst = await makeScratchBranch('conflict-preview-dst');

		// Both branches edit the anchor to incompatible content.
		await commitFile(src, fx.anchorPath, 'src version of anchor\n', 'conflict: src');
		await commitFile(dst, fx.anchorPath, 'dst version of anchor\n', 'conflict: dst');

		// Preview src → dst, switched to dst first.
		await fx.rawCm(['switch', dst]);
		const report = await fx.backend.checkMergeAllowed(src, dst);

		expect(report.canMerge).toBe(false);
		expect(report.conflicts.length).toBeGreaterThan(0);
		// The conflict entry must be structured (this is what F2's parser fix surfaces).
		const anchorConflict = report.conflicts.find(c => c.path.endsWith('anchor.txt'));
		expect(anchorConflict).toBeDefined();
		expect(anchorConflict!.resolution).toBe('unresolved');
		expect(anchorConflict!.srcRevSpec).toMatch(/^cs:\d+$/);
		expect(anchorConflict!.dstRevSpec).toMatch(/^cs:\d+$/);
	});

	// ── F2: execute with conflict, manual strategy — no silent drops ───

	it('F2: executeMerge with mergeStrategy=manual surfaces every FILE_CONFLICT', async () => {
		const src = await makeScratchBranch('f2-src');
		const dst = await makeScratchBranch('f2-dst');

		await commitFile(src, fx.anchorPath, 'src side\n', 'f2: src diverges');
		await commitFile(dst, fx.anchorPath, 'dst side\n', 'f2: dst diverges');

		// Execute the merge in manual mode. The wrapper runs preview first;
		// because the preview reports FILE_CONFLICT, executeMerge returns
		// without invoking `cm merge --merge` — so Plastic's registered
		// mergetool never has a chance to spawn (see Screenshot_101 report).
		await fx.rawCm(['switch', dst]);
		const result = await fx.backend.executeMerge(src, dst, 'integration-test-f2', 'manual');

		// changesetId 0 because manual mode doesn't execute when conflicts exist.
		expect(result.changesetId).toBe(0);
		expect(result.conflicts.length).toBeGreaterThan(0);
		const anchorConflict = result.conflicts.find(c => c.path.endsWith('anchor.txt'));
		expect(anchorConflict).toBeDefined();
		expect(anchorConflict!.resolution).toBe('unresolved');
	});

	// ── F5/mergetool: threeWayAuto must NOT spawn mergetool on conflict ─

	it('threeWayAuto with conflict returns conflicts without spawning mergetool', async () => {
		// Regression guard for the 2026-05-21 Screenshot_101 report: prior
		// to this fix, threeWayAuto (the default strategy) would call
		// `cm merge --merge` with --nointeractiveresolution, which still
		// launched Plastic's registered mergetool (`plastic xmerge`) as a
		// detached process whenever it couldn't auto-resolve text conflicts.
		// The new preview-first guard refuses to execute when a conflict
		// would trigger that spawn.
		const src = await makeScratchBranch('threeway-src');
		const dst = await makeScratchBranch('threeway-dst');

		await commitFile(src, fx.anchorPath, 'three-way src side\n', 'threeway: src diverges');
		await commitFile(dst, fx.anchorPath, 'three-way dst side\n', 'threeway: dst diverges');

		await fx.rawCm(['switch', dst]);
		const result = await fx.backend.executeMerge(src, dst, 'integration-threeway', 'threeWayAuto');

		// preview-first short-circuited the merge; no commit happened.
		expect(result.changesetId).toBe(0);
		// But the caller still sees the structured conflict (F2 stays satisfied).
		expect(result.conflicts.length).toBeGreaterThan(0);
		expect(result.autoResolved).toHaveLength(0);
		expect(result.mergedPaths).toHaveLength(0);
	});

	// ── F2: execute with auto-resolution — auto-resolved must be visible ─

	it('F2: executeMerge with keepSource surfaces auto-resolved conflicts in autoResolved[]', async () => {
		const src = await makeScratchBranch('f2-auto-src');
		const dst = await makeScratchBranch('f2-auto-dst');

		await commitFile(src, fx.anchorPath, 'auto-resolved src side\n', 'f2-auto: src');
		await commitFile(dst, fx.anchorPath, 'auto-resolved dst side\n', 'f2-auto: dst');

		await fx.rawCm(['switch', dst]);
		const result = await fx.backend.executeMerge(src, dst, 'integration-test-f2-auto', 'keepSource');

		// Pre-C2: cm auto-resolved to dst (or src per strategy), exit 0,
		// wrapper returned conflicts: [] — silent dropping of src-side changes.
		// Post-C2: the FILE_CONFLICT line is parsed and surfaced in autoResolved[]
		// with the resolution direction so the caller can audit.
		const totalConflicts = result.conflicts.length + result.autoResolved.length;
		expect(totalConflicts).toBeGreaterThan(0);
		const anchorTouched = result.autoResolved.find(c => c.path.endsWith('anchor.txt'))
			?? result.conflicts.find(c => c.path.endsWith('anchor.txt'));
		expect(anchorTouched).toBeDefined();
		// And mergedPaths reports every file the engine touched.
		expect(result.mergedPaths.length).toBeGreaterThan(0);
		expect(result.mergedPaths.some(p => p.toLowerCase().includes('anchor.txt'))).toBe(true);
	});
});
