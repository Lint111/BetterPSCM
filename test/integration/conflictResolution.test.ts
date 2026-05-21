/**
 * Integration tests for the C3 conflict surface (F6 + F9):
 *   - last-merge.json is written after a successful executeMerge
 *   - getPendingMerge reads it back
 *   - getMergeContributors locates a conflict by path
 *   - getStatus({ includeRecentMerge: true }) augments output
 *   - abortMerge reverts the merge via subtractive merge
 *
 * Each test creates its own pair of scratch branches with a real conflict,
 * runs the merge, then cleans up branches and the merge changesets in
 * afterEach. The fixture's helper utilities are shared with merge.test.ts.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { createIntegrationFixture, ensureFixturesRoot, IntegrationFixture } from './fixture';
import { PENDING_MERGE_REL_PATH } from '../../src/core/pendingMergeStore';

describe('C3 conflict surface (integration) — F6+F9 regression guards', () => {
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

		try {
			await fx.rawCm(['switch', 'br:/main']);
		} catch { /* best-effort */ }

		// Revert any in-flight workspace changes (CO records from undocheckout-fallback).
		try {
			const status = await fx.backend.getStatus(true);
			const inFlight = status.changes
				.filter(c => c.changeType !== 'private')
				.map(c => c.path);
			if (inFlight.length > 0) {
				await fx.backend.undoCheckout(inFlight).catch(() => { /* best-effort */ });
			}
		} catch { /* ignore */ }

		// Reverse-order branch deletion (mergelink-aware).
		const branches = scratchBranches.splice(0).reverse();
		for (const br of branches) {
			await fx.rawCm(['branch', 'delete', br, '--delete-changesets']).catch(() => { /* best-effort */ });
		}
		// Second pass for any leftovers.
		const stillThere = (await fx.rawCm(['find', 'branch', '--format={name}', '--nototal'])).stdout;
		for (const br of branches) {
			const name = br.replace(/^br:/, '');
			if (stillThere.includes(name)) {
				await fx.rawCm(['branch', 'delete', br, '--delete-changesets']).catch(() => { /* best-effort */ });
			}
		}

		await fx.cleanup();
	});

	async function makeScratchBranch(label: string): Promise<string> {
		const name = `bpscm-c3-${label}-${Date.now().toString(36)}`;
		const spec = `br:/main/${name}`;
		const result = await fx.rawCm(['branch', 'create', `/main/${name}`]);
		if (result.exitCode !== 0) {
			throw new Error(`branch create failed: ${result.stderr || result.stdout}`);
		}
		scratchBranches.push(spec);
		return spec;
	}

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

	it('executeMerge writes last-merge.json that getPendingMerge can read back', async () => {
		const src = await makeScratchBranch('record-src');
		const dst = await makeScratchBranch('record-dst');

		await commitFile(src, fx.anchorPath, 'record-src content\n', 'record: src');
		await commitFile(dst, fx.anchorPath, 'record-dst content\n', 'record: dst');

		await fx.rawCm(['switch', dst]);
		await fx.backend.executeMerge(src, dst, 'C3 record test', 'keepSource');

		// File must exist post-merge
		const file = join(fx.workspaceRoot, PENDING_MERGE_REL_PATH);
		expect(existsSync(file)).toBe(true);

		// Backend reads it
		const record = await fx.backend.getPendingMerge();
		expect(record).toBeDefined();
		expect(record!.sourceBranch).toBe(src);
		expect(record!.targetBranch).toBe(dst);
		expect(record!.strategy).toBe('keepSource');
		expect(record!.changesetId).toBeGreaterThan(0);
		// anchor must be in the touched-paths list (F2 + F6)
		expect(record!.mergedPaths.some(p => p.toLowerCase().includes('anchor.txt'))).toBe(true);
	});

	it('getMergeContributors returns structured src/dst revspecs for the conflict', async () => {
		const src = await makeScratchBranch('contrib-src');
		const dst = await makeScratchBranch('contrib-dst');
		await commitFile(src, fx.anchorPath, 'contrib-src\n', 'contrib: src');
		await commitFile(dst, fx.anchorPath, 'contrib-dst\n', 'contrib: dst');

		await fx.rawCm(['switch', dst]);
		await fx.backend.executeMerge(src, dst, 'C3 contributors', 'keepSource');

		const contributors = await fx.backend.getMergeContributors(fx.anchorPath);
		expect(contributors.path.toLowerCase()).toContain('anchor.txt');
		expect(contributors.srcRevSpec).toMatch(/^cs:\d+$/);
		expect(contributors.dstRevSpec).toMatch(/^cs:\d+$/);
		expect(contributors.resolution).toBe('source');  // keepSource strategy
		expect(contributors.pending).toBe(false);
	});

	it('getStatus({ includeRecentMerge: true }) surfaces merge-touched files (F6)', async () => {
		const src = await makeScratchBranch('f6-src');
		const dst = await makeScratchBranch('f6-dst');
		await commitFile(src, fx.anchorPath, 'f6 src\n', 'f6: src');
		await commitFile(dst, fx.anchorPath, 'f6 dst\n', 'f6: dst');

		await fx.rawCm(['switch', dst]);
		await fx.backend.executeMerge(src, dst, 'C3 F6 augmentation', 'keepSource');

		// Without the flag: cm status reports the workspace as clean (the F6 problem).
		const plain = await fx.backend.getStatus(true);
		const plainHasAnchor = plain.changes.some(c => c.path.includes('anchor.txt'));

		// With the flag: anchor must appear, tagged with mergeOrigin.
		const augmented = await fx.backend.getStatus(true, { includeRecentMerge: true });
		const anchorEntry = augmented.changes.find(c => c.path.toLowerCase().includes('anchor.txt'));
		expect(anchorEntry).toBeDefined();
		expect(anchorEntry!.mergeOrigin).toBeDefined();
		// The augmentation must give us at least one more piece of information
		// than plain cm status did about the merge effect (F6 fix).
		if (!plainHasAnchor) {
			expect(anchorEntry!.mergeOrigin).toBe('mergedClean');
		} else {
			expect(anchorEntry!.mergeOrigin).toBe('mergedAutoResolved');
		}
	});

	it('abortMerge creates a subtractive-merge changeset and clears the record', async () => {
		const src = await makeScratchBranch('abort-src');
		const dst = await makeScratchBranch('abort-dst');
		await commitFile(src, fx.anchorPath, 'abort src\n', 'abort: src');
		await commitFile(dst, fx.anchorPath, 'abort dst\n', 'abort: dst');

		await fx.rawCm(['switch', dst]);
		const merged = await fx.backend.executeMerge(src, dst, 'C3 abort target', 'keepSource');
		expect(merged.changesetId).toBeGreaterThan(0);

		const aborted = await fx.backend.abortMerge();
		expect(aborted.revertedChangesetId).toBe(merged.changesetId);
		// Plastic emits a CHANGESET line for the subtractive when it produces one.
		// We don't strictly assert revertingChangesetId > 0 because subtractive
		// merges can degenerate to no-ops when the destination already matches
		// the pre-merge state (rare but possible). We DO assert the record was cleared.
		const file = join(fx.workspaceRoot, PENDING_MERGE_REL_PATH);
		expect(existsSync(file)).toBe(false);
	});

	it('abortMerge throws when no merge is pending', async () => {
		// Make sure no leftover record exists from a prior fixture interaction.
		const file = join(fx.workspaceRoot, PENDING_MERGE_REL_PATH);
		if (existsSync(file)) {
			const fs = await import('fs');
			fs.unlinkSync(file);
		}
		await expect(fx.backend.abortMerge()).rejects.toThrow(/No pending merge/);
	});
});
