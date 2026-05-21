/**
 * Tests for F13 — protectedPaths violation detection.
 *
 * Builds canned MergeReport fixtures and verifies that deletions are
 * extracted correctly from both APPLY|DEL (sourceOnlyChanges) and
 * directoryOps strings, then matched against caller-supplied globs.
 */
import { describe, it, expect } from 'vitest';
import {
	collectDeletionPaths,
	findProtectedPathViolations,
} from '../../../src/util/protectedPaths';
import type { MergeReport } from '../../../src/core/types';

function fakeReport(partial: Partial<MergeReport> = {}): MergeReport {
	return {
		canMerge: partial.canMerge ?? true,
		conflicts: partial.conflicts ?? [],
		sourceOnlyChanges: partial.sourceOnlyChanges ?? [],
		directoryOps: partial.directoryOps ?? [],
		changesetsToMerge: partial.changesetsToMerge ?? 0,
		message: partial.message,
	};
}

describe('collectDeletionPaths', () => {
	it('extracts type="deleted" entries from sourceOnlyChanges', () => {
		const report = fakeReport({
			sourceOnlyChanges: [
				{ path: 'docs/old.md', type: 'deleted' },
				{ path: 'src/new.cs', type: 'added' },
				{ path: 'docs/api.md', type: 'deleted' },
			],
		});
		expect(collectDeletionPaths(report)).toEqual(['docs/old.md', 'docs/api.md']);
	});

	it('extracts deletions from directoryOps DEL / DELETE / DELETED forms', () => {
		const report = fakeReport({
			directoryOps: [
				'DEL /docs',
				'DELETE /assets/legacy',
				'DELETED /tmp',
				'ADD /new/dir',  // should NOT be picked up
			],
		});
		expect(collectDeletionPaths(report)).toEqual(['/docs', '/assets/legacy', '/tmp']);
	});

	it('combines sourceOnlyChanges and directoryOps deletions', () => {
		const report = fakeReport({
			sourceOnlyChanges: [{ path: 'docs/a.md', type: 'deleted' }],
			directoryOps: ['DEL /docs/old-dir'],
		});
		expect(collectDeletionPaths(report)).toEqual(['docs/a.md', '/docs/old-dir']);
	});

	it('returns empty when no deletions present', () => {
		const report = fakeReport({
			sourceOnlyChanges: [{ path: 'src/x.cs', type: 'changed' }],
			directoryOps: ['ADD /new'],
		});
		expect(collectDeletionPaths(report)).toEqual([]);
	});
});

describe('findProtectedPathViolations', () => {
	it('returns empty when no patterns are configured', () => {
		const report = fakeReport({
			sourceOnlyChanges: [{ path: 'docs/old.md', type: 'deleted' }],
		});
		expect(findProtectedPathViolations(report, undefined)).toEqual([]);
		expect(findProtectedPathViolations(report, [])).toEqual([]);
	});

	it('matches deletions against glob patterns (DA docs/** case)', () => {
		const report = fakeReport({
			sourceOnlyChanges: [
				{ path: 'docs/da-tech-conventions.md', type: 'deleted' },
				{ path: 'src/legit.cs', type: 'deleted' },
			],
		});
		expect(findProtectedPathViolations(report, ['docs/**'])).toEqual([
			'docs/da-tech-conventions.md',
		]);
	});

	it('matches deletions from directoryOps too', () => {
		const report = fakeReport({
			directoryOps: ['DEL /docs/api'],
		});
		expect(findProtectedPathViolations(report, ['docs/**'])).toEqual(['/docs/api']);
	});

	it('supports multiple patterns', () => {
		const report = fakeReport({
			sourceOnlyChanges: [
				{ path: 'docs/api.md', type: 'deleted' },
				{ path: 'src/Foo.cs', type: 'deleted' },
				{ path: 'Assets/icon.png', type: 'deleted' },
			],
		});
		const hits = findProtectedPathViolations(report, ['docs/**', '**/*.cs']);
		expect(hits).toContain('docs/api.md');
		expect(hits).toContain('src/Foo.cs');
		expect(hits).not.toContain('Assets/icon.png');
	});

	it('does NOT match additions or modifications — deletions only', () => {
		const report = fakeReport({
			sourceOnlyChanges: [
				{ path: 'docs/new.md', type: 'added' },
				{ path: 'docs/edit.md', type: 'changed' },
			],
		});
		expect(findProtectedPathViolations(report, ['docs/**'])).toEqual([]);
	});
});
