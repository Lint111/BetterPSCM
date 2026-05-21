/**
 * Tests for the headless-safety guard. Pure-function unit suite — no I/O,
 * no mocks needed. Drives `guardCmArgs` with every shape in the rules table
 * plus the policy fall-throughs.
 */
import { describe, it, expect } from 'vitest';
import { guardCmArgs, CmGuardRejection } from '../../../src/core/cmGuard';

describe('cmGuard — empty/edge inputs', () => {
	it('passes empty argv', () => {
		const d = guardCmArgs([]);
		expect(d.action).toBe('pass');
	});

	it('passes argv with only flags (no verb)', () => {
		const d = guardCmArgs(['--help']);
		expect(d.action).toBe('pass');
	});

	it('passes unknown verb unchanged', () => {
		const d = guardCmArgs(['flarp', 'foo']);
		expect(d.action).toBe('pass');
		expect(d.args).toEqual(['flarp', 'foo']);
	});
});

describe('cmGuard — GUI-only verbs are rejected', () => {
	it.each(['gui', 'wkgui', 'branchexplorer', 'showmergetool'])('rejects %s', (verb) => {
		const d = guardCmArgs([verb]);
		expect(d.action).toBe('reject');
		expect(d.reason).toContain('headless');
		expect(d.suggestion).toBeTruthy();
	});

	it('reject decision can be thrown as CmGuardRejection', () => {
		const d = guardCmArgs(['gui']);
		expect(d.action).toBe('reject');
		const err = new CmGuardRejection(d);
		expect(err).toBeInstanceOf(Error);
		expect(err.decision).toBe(d);
	});
});

describe('cmGuard — diff', () => {
	it('rewrites bare working-copy diff to inject --format', () => {
		const d = guardCmArgs(['diff', '/path/to/file.cs']);
		expect(d.action).toBe('rewrite');
		expect(d.addedFlags).toContain('--format={path}|{status}');
		expect(d.args[0]).toBe('diff');
		expect(d.args[1]).toMatch(/^--format=/);
		expect(d.args[2]).toBe('/path/to/file.cs');
	});

	it('passes diff with --format already present', () => {
		const d = guardCmArgs(['diff', '--format={path}', '/path/foo']);
		expect(d.action).toBe('pass');
	});

	it('passes diff with --xml present', () => {
		const d = guardCmArgs(['diff', '--xml', '/path/foo']);
		expect(d.action).toBe('pass');
	});

	it('passes diff between two revspecs (cs:N cs:M)', () => {
		const d = guardCmArgs(['diff', 'cs:100', 'cs:101']);
		expect(d.action).toBe('pass');
		expect(d.reason).toContain('revspec');
	});

	it('passes diff between two revspecs of different families', () => {
		const d = guardCmArgs(['diff', 'cs:100', 'br:/main']);
		expect(d.action).toBe('pass');
	});

	it('strict mode rejects bare `cm diff` with no positional', () => {
		const d = guardCmArgs(['diff'], 'strict');
		expect(d.action).toBe('reject');
		expect(d.reason).toContain('opens the GUI');
	});

	it('permissive mode still rewrites diff with no positional rather than passing', () => {
		// Sanity check: even in permissive mode we don't silently allow the
		// canonical stall when we know we can fix it. Only the strict-only
		// rejection branch differs; the rewrite path applies in both modes.
		const d = guardCmArgs(['diff'], 'permissive');
		expect(d.action).toBe('rewrite');
	});

	it('rewrites single-revspec diff (working-copy vs revspec)', () => {
		// `cm diff cs:100` (single revspec, only one positional) opens the GUI
		// because Plastic interprets it as workspace-vs-cs:100. We treat any
		// 1-positional diff as footgun-prone.
		const d = guardCmArgs(['diff', 'cs:100']);
		expect(d.action).toBe('rewrite');
	});
});

describe('cmGuard — merge', () => {
	it('injects all three machine-readable flags on a bare merge', () => {
		const d = guardCmArgs(['merge', 'br:/main', '--to=br:/feat']);
		expect(d.action).toBe('rewrite');
		expect(d.addedFlags).toEqual(expect.arrayContaining([
			'--machinereadable',
			'--fieldseparator=|',
			'--endlineseparator=\\n',
		]));
	});

	it('passes merge with all flags already present', () => {
		const d = guardCmArgs([
			'merge', 'br:/main', '--to=br:/feat',
			'--machinereadable',
			'--fieldseparator=|',
			'--endlineseparator=\\n',
			'--nointeractiveresolution',
		]);
		expect(d.action).toBe('pass');
	});

	it('injects only missing flags (no double-inject)', () => {
		const d = guardCmArgs([
			'merge', 'br:/main',
			'--machinereadable',
		]);
		expect(d.action).toBe('rewrite');
		expect(d.addedFlags).not.toContain('--machinereadable');
		expect(d.addedFlags).toContain('--fieldseparator=|');
		expect(d.addedFlags).toContain('--endlineseparator=\\n');
	});

	it('always injects --nointeractiveresolution on merge (F5 belt-and-suspenders)', () => {
		// C2 update: --nointeractiveresolution is unconditional on merge.
		// Previously it was only added with --resolveconflict, but Plastic's
		// merge engine can launch the mergetool GUI on any conflict the
		// auto-resolution strategy can't decisively handle, regardless of
		// whether it's a resolveconflict call or a plain merge. We saw this
		// hang real integration tests at 60s in C2 development.
		const d = guardCmArgs([
			'merge', 'br:/main',
			'--machinereadable',
			'--fieldseparator=|',
			'--endlineseparator=\\n',
		]);
		expect(d.action).toBe('rewrite');
		expect(d.addedFlags).toContain('--nointeractiveresolution');
	});

	it('does not double-inject --nointeractiveresolution when caller already passed it', () => {
		const d = guardCmArgs([
			'merge', 'br:/main',
			'--machinereadable',
			'--fieldseparator=|',
			'--endlineseparator=\\n',
			'--nointeractiveresolution',
		]);
		expect(d.action).toBe('pass');
	});
});

describe('cmGuard — status', () => {
	it('injects --machinereadable on bare status', () => {
		const d = guardCmArgs(['status']);
		expect(d.action).toBe('rewrite');
		expect(d.addedFlags).toContain('--machinereadable');
	});

	it('passes status with --machinereadable', () => {
		const d = guardCmArgs(['status', '--machinereadable']);
		expect(d.action).toBe('pass');
	});

	it('passes status with --xml', () => {
		const d = guardCmArgs(['status', '--xml']);
		expect(d.action).toBe('pass');
	});

	it('recognizes the `st` alias', () => {
		const d = guardCmArgs(['st']);
		expect(d.action).toBe('rewrite');
		expect(d.addedFlags).toContain('--machinereadable');
	});
});

describe('cmGuard — find', () => {
	it('injects --nototal on bare find', () => {
		const d = guardCmArgs(['find', 'branch']);
		expect(d.action).toBe('rewrite');
		expect(d.addedFlags).toContain('--nototal');
	});

	it('passes find with --nototal', () => {
		const d = guardCmArgs(['find', 'branch', '--nototal']);
		expect(d.action).toBe('pass');
	});
});

describe('cmGuard — history', () => {
	it('passes history with a path', () => {
		const d = guardCmArgs(['history', '/path/foo.cs']);
		expect(d.action).toBe('pass');
	});

	it('rejects history with no path (opens GUI)', () => {
		const d = guardCmArgs(['history']);
		expect(d.action).toBe('reject');
		expect(d.reason).toContain('GUI');
	});
});

describe('cmGuard — idempotence', () => {
	it('rewriting twice yields the same result (pass on the second pass)', () => {
		const first = guardCmArgs(['merge', 'br:/main']);
		expect(first.action).toBe('rewrite');
		const second = guardCmArgs(first.args);
		expect(second.action).toBe('pass');
		expect(second.args).toEqual(first.args);
	});

	it('rewriting diff twice yields the same result', () => {
		const first = guardCmArgs(['diff', '/path/foo']);
		expect(first.action).toBe('rewrite');
		const second = guardCmArgs(first.args);
		expect(second.action).toBe('pass');
	});

	it('rewriting status twice yields the same result', () => {
		const first = guardCmArgs(['status']);
		const second = guardCmArgs(first.args);
		expect(second.action).toBe('pass');
	});
});
