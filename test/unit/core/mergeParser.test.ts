/**
 * Tests for the merge output parser. Fixtures are real `cm merge --machinereadable`
 * output captured from Plastic SCM 11.0.16 against the testEnviroment workspace
 * on 2026-05-21 (see docs/plans/2026-05-21-mcp-merge-fixes.md for the probe log).
 *
 * The parser is the single source of truth for the F1+F2 fixes:
 *   - F1: usage-banner output must throw MergeParseError, never become conflicts.
 *   - F2: every FILE_CONFLICT must surface, regardless of cm exit code or
 *         whether auto-resolution applied.
 */
import { describe, it, expect } from 'vitest';
import {
	parseMergePreview,
	parseMergeExecute,
	tokenizeMergeOutput,
	MergeParseError,
} from '../../../src/core/mergeParser';

// ── Captured fixtures ──────────────────────────────────────────────────

/** Clean preview — branch adds a directory + file, no conflicts. */
const CLEAN_PREVIEW = [
	'APPLY|ADD|/__bpscm_c2_probe__\\n',
	'APPLY|ADD|/__bpscm_c2_probe__/probe.txt\\n',
].join('\n');

/** Preview with one conflict on anchor.txt plus the clean adds from above. */
const CONFLICT_PREVIEW = [
	'APPLY|ADD|/__bpscm_c2_probe__\\n',
	'APPLY|ADD|/__bpscm_c2_probe__/probe.txt\\n',
	'FILE_CONFLICT|/__bpscm_integration__/anchor.txt|12|14|15|33\\n',
].join('\n');

/** Executed merge with --automaticresolution=src. Conflict pairs with DO_MERGE. */
const EXECUTE_AUTO_RESOLVED = [
	'APPLY|ADD|/__bpscm_c2_probe__\\n',
	'APPLY|ADD|/__bpscm_c2_probe__/probe.txt\\n',
	'FILE_CONFLICT|/__bpscm_integration__/anchor.txt|12|14|15|33\\n',
	'DO_COPIED|c:\\Users\\liory\\wkspaces\\testEnviroment\\__bpscm_c2_probe__\\n',
	'DO_COPIED|c:\\Users\\liory\\wkspaces\\testEnviroment\\__bpscm_c2_probe__\\probe.txt\\n',
	'DO_MERGE|c:\\Users\\liory\\wkspaces\\testEnviroment\\__bpscm_integration__\\anchor.txt\\n',
].join('\n');

/** Hypothetical mixed scenario — two conflicts, one auto-resolved, one not. */
const EXECUTE_MIXED = [
	'APPLY|ADD|/new-file.txt\\n',
	'FILE_CONFLICT|/path/auto.cs|10|20|30|5\\n',
	'FILE_CONFLICT|/path/manual.cs|11|21|31|6\\n',
	'DO_MERGE|c:\\ws\\path\\auto.cs\\n',
].join('\n');

/** What cm emits when handed a fictional flag like --preview. */
const USAGE_BANNER = `merge: Unexpected option --preview
Merges a branch with another branch.

Usage:
    cm merge ...
`;

// ── tokenizeMergeOutput ────────────────────────────────────────────────

describe('tokenizeMergeOutput', () => {
	it('strips the literal \\n suffix from each line', () => {
		const events = tokenizeMergeOutput(CLEAN_PREVIEW, '');
		expect(events).toHaveLength(2);
		expect(events[0].raw).toBe('APPLY|ADD|/__bpscm_c2_probe__');
		expect(events[0].kind).toBe('apply');
		expect(events[1].fields[2]).toBe('/__bpscm_c2_probe__/probe.txt');
	});

	it('throws MergeParseError on usage banner input (F1 trap)', () => {
		expect(() => tokenizeMergeOutput('', USAGE_BANNER)).toThrow(MergeParseError);
	});

	it('throws when the banner appears in stdout instead of stderr', () => {
		expect(() => tokenizeMergeOutput(USAGE_BANNER, '')).toThrow(MergeParseError);
	});

	it('classifies all known verbs', () => {
		const events = tokenizeMergeOutput(EXECUTE_AUTO_RESOLVED, '');
		const kinds = events.map((e) => e.kind);
		expect(kinds).toContain('apply');
		expect(kinds).toContain('fileConflict');
		expect(kinds).toContain('doCopied');
		expect(kinds).toContain('doMerge');
	});

	it('reports unknown verbs as kind="unknown" without throwing', () => {
		const events = tokenizeMergeOutput('NEW_VERB|/path\\n', '');
		expect(events).toHaveLength(1);
		expect(events[0].kind).toBe('unknown');
	});
});

// ── parseMergePreview ──────────────────────────────────────────────────

describe('parseMergePreview', () => {
	it('returns canMerge=true for a clean preview', () => {
		const report = parseMergePreview(CLEAN_PREVIEW, '', 0);
		expect(report.canMerge).toBe(true);
		expect(report.conflicts).toHaveLength(0);
	});

	it('captures APPLY lines as sourceOnlyChanges or directoryOps', () => {
		const report = parseMergePreview(CLEAN_PREVIEW, '', 0);
		// /__bpscm_c2_probe__ (no extension, looks like dir) → directoryOps
		// /__bpscm_c2_probe__/probe.txt → sourceOnlyChanges
		expect(report.directoryOps.some((op) => op.includes('__bpscm_c2_probe__'))).toBe(true);
		expect(report.sourceOnlyChanges.some((c) => c.path.endsWith('probe.txt'))).toBe(true);
	});

	it('returns canMerge=false when FILE_CONFLICT is present', () => {
		const report = parseMergePreview(CONFLICT_PREVIEW, '', 0);
		expect(report.canMerge).toBe(false);
		expect(report.conflicts).toHaveLength(1);
	});

	it('parses conflict fields into MergeConflictInfo', () => {
		const report = parseMergePreview(CONFLICT_PREVIEW, '', 0);
		const c = report.conflicts[0];
		expect(c.path).toBe('/__bpscm_integration__/anchor.txt');
		expect(c.baseRevSpec).toBe('cs:12');
		expect(c.srcRevSpec).toBe('cs:14');
		expect(c.dstRevSpec).toBe('cs:15');
		expect(c.conflictIndex).toBe(33);
		expect(c.resolution).toBe('unresolved');
	});

	it('throws on usage-banner output (F1 — does NOT return help text as conflicts)', () => {
		expect(() => parseMergePreview('', USAGE_BANNER, 1)).toThrow(MergeParseError);
	});

	it('exit code 0 with conflicts → canMerge=false, no message', () => {
		const report = parseMergePreview(CONFLICT_PREVIEW, '', 0);
		expect(report.canMerge).toBe(false);
		expect(report.message).toBeUndefined();
	});

	it('exit code != 0 with no conflicts surfaces error message', () => {
		const report = parseMergePreview('', 'some other error', 1);
		expect(report.canMerge).toBe(true);  // no conflicts found
		expect(report.message).toBe('some other error');
	});
});

// ── parseMergeExecute ──────────────────────────────────────────────────

describe('parseMergeExecute', () => {
	it('surfaces auto-resolved conflict + paired DO_* event', () => {
		const result = parseMergeExecute(EXECUTE_AUTO_RESOLVED, '', 0, 'keepSource');
		// Anchor conflict was auto-resolved via DO_MERGE
		expect(result.conflicts).toHaveLength(0);
		expect(result.autoResolved).toHaveLength(1);
		expect(result.autoResolved[0].path).toBe('/__bpscm_integration__/anchor.txt');
	});

	it('populates mergedPaths with every touched file (F2 regression guard)', () => {
		const result = parseMergeExecute(EXECUTE_AUTO_RESOLVED, '', 0, 'keepSource');
		expect(result.mergedPaths.length).toBeGreaterThan(0);
		// Both the cleanly-added probe.txt AND the conflict-merged anchor must appear.
		expect(result.mergedPaths.some((p) => p.includes('probe.txt'))).toBe(true);
		expect(result.mergedPaths.some((p) => p.includes('anchor.txt'))).toBe(true);
	});

	it('separates auto-resolved from unresolved conflicts', () => {
		const result = parseMergeExecute(EXECUTE_MIXED, '', 0, 'threeWayAuto');
		// auto.cs was paired with DO_MERGE → auto-resolved.
		// manual.cs had no DO_* → still unresolved.
		expect(result.autoResolved.map((c) => c.path)).toContain('/path/auto.cs');
		expect(result.conflicts.map((c) => c.path)).toContain('/path/manual.cs');
	});

	it('marks DO_COPIED-paired conflicts as source when strategy=keepSource', () => {
		const stdout = [
			'FILE_CONFLICT|/foo.cs|10|20|30|1\\n',
			'DO_COPIED|c:\\ws\\foo.cs\\n',
		].join('\n');
		const result = parseMergeExecute(stdout, '', 0, 'keepSource');
		expect(result.autoResolved[0].resolution).toBe('source');
	});

	it('marks DO_MERGE-paired conflicts as threeWay when strategy=threeWayAuto', () => {
		const stdout = [
			'FILE_CONFLICT|/foo.cs|10|20|30|1\\n',
			'DO_MERGE|c:\\ws\\foo.cs\\n',
		].join('\n');
		const result = parseMergeExecute(stdout, '', 0, 'threeWayAuto');
		expect(result.autoResolved[0].resolution).toBe('threeWay');
	});

	it('marks unpaired conflicts as manual when strategy=manual', () => {
		const stdout = 'FILE_CONFLICT|/foo.cs|10|20|30|1\\n';
		const result = parseMergeExecute(stdout, '', 0, 'manual');
		expect(result.conflicts).toHaveLength(1);
		expect(result.conflicts[0].resolution).toBe('unresolved');
	});

	it('throws MergeParseError on usage banner regardless of exit code', () => {
		expect(() => parseMergeExecute('', USAGE_BANNER, 1, 'threeWayAuto')).toThrow(MergeParseError);
	});

	it('throws when cm exits non-zero with empty output', () => {
		expect(() => parseMergeExecute('', '', 1, 'threeWayAuto')).toThrow(MergeParseError);
	});

	it('returns empty result on success with no events (no-op merge)', () => {
		const result = parseMergeExecute('', '', 0, 'threeWayAuto');
		expect(result.conflicts).toHaveLength(0);
		expect(result.autoResolved).toHaveLength(0);
		expect(result.mergedPaths).toHaveLength(0);
	});

	it('extracts changeset ID when cm emits a success line', () => {
		const stdout = 'APPLY|ADD|/foo\\nCreated changeset cs:42@br:/main';
		const result = parseMergeExecute(stdout, '', 0, 'threeWayAuto');
		expect(result.changesetId).toBe(42);
	});
});

// F17 (D4, 0.7.0): cm merge --printcontributors emits per-hunk resolution
// decisions. Parser must bucket them into mergeHunksByPath without
// disturbing the existing FILE_CONFLICT / DO_* handling.
describe('parseMergeExecute — F17 per-hunk contributors', () => {
	it('parses CONTRIB lines and buckets by path', () => {
		const stdout = [
			'FILE_CONFLICT|/foo.cs|10|20|30|1',
			'CONTRIB|/foo.cs|100|115|src',
			'CONTRIB|/foo.cs|200|205|dst',
			'CONTRIB|/foo.cs|330|330|merged',
			'CHANGESET|cs:99@/main/feat@repo@srv',
		].join('\n');
		const result = parseMergeExecute(stdout, '', 0, 'threeWayAuto');
		expect(result.mergeHunksByPath).toBeDefined();
		const hunks = result.mergeHunksByPath!['/foo.cs'];
		expect(hunks).toBeDefined();
		expect(hunks).toHaveLength(3);
		expect(hunks[0]).toEqual({ lineStart: 100, lineEnd: 115, source: 'src' });
		expect(hunks[1]).toEqual({ lineStart: 200, lineEnd: 205, source: 'dst' });
		expect(hunks[2]).toEqual({ lineStart: 330, lineEnd: 330, source: 'merged' });
	});

	it('accepts HUNK and MERGE_HUNK verbs in addition to CONTRIB', () => {
		const stdout = [
			'HUNK|/a.cs|1|10|src',
			'MERGE_HUNK|/b.cs|5|5|dst',
		].join('\n');
		const result = parseMergeExecute(stdout, '', 0, 'threeWayAuto');
		expect(result.mergeHunksByPath!['/a.cs'][0].source).toBe('src');
		expect(result.mergeHunksByPath!['/b.cs'][0].source).toBe('dst');
	});

	it('falls back to lineEnd=lineStart for single-line hunks (missing end field)', () => {
		const stdout = 'CONTRIB|/foo.cs|42||merged';
		const result = parseMergeExecute(stdout, '', 0, 'threeWayAuto');
		const hunks = result.mergeHunksByPath!['/foo.cs'];
		expect(hunks[0]).toEqual({ lineStart: 42, lineEnd: 42, source: 'merged' });
	});

	it('maps source tolerantly — "destination" → "dst", "ancestor" → "base", "3way" → "merged"', () => {
		const stdout = [
			'CONTRIB|/foo.cs|1|1|destination',
			'CONTRIB|/foo.cs|2|2|ancestor',
			'CONTRIB|/foo.cs|3|3|3way',
		].join('\n');
		const result = parseMergeExecute(stdout, '', 0, 'threeWayAuto');
		const hunks = result.mergeHunksByPath!['/foo.cs'];
		expect(hunks.map((h) => h.source)).toEqual(['dst', 'base', 'merged']);
	});

	it('keeps rawSource when cm emits an unrecognised contributor token', () => {
		const stdout = 'CONTRIB|/foo.cs|1|1|x-snowflake-resolver';
		const result = parseMergeExecute(stdout, '', 0, 'threeWayAuto');
		const hunks = result.mergeHunksByPath!['/foo.cs'];
		expect(hunks[0].source).toBe('unknown');
		expect(hunks[0].rawSource).toBe('x-snowflake-resolver');
	});

	it('omits mergeHunksByPath entirely when no contributor lines are present', () => {
		const stdout = [
			'APPLY|ADD|/foo',
			'CHANGESET|cs:42@/main@repo@srv',
		].join('\n');
		const result = parseMergeExecute(stdout, '', 0, 'threeWayAuto');
		expect(result.mergeHunksByPath).toBeUndefined();
	});

	it('silently skips malformed contributor lines (missing path / bad line numbers)', () => {
		const stdout = [
			'CONTRIB||10|15|src',       // empty path
			'CONTRIB|/foo.cs|abc|10|src', // non-numeric lineStart
			'CONTRIB|/foo.cs|10|20|src',  // valid → kept
		].join('\n');
		const result = parseMergeExecute(stdout, '', 0, 'threeWayAuto');
		const hunks = result.mergeHunksByPath?.['/foo.cs'];
		expect(hunks).toHaveLength(1);
		expect(hunks![0].lineStart).toBe(10);
	});
});
