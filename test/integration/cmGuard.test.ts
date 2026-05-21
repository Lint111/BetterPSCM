/**
 * Integration tests for the headless-safety guard (C1).
 *
 * Two layers under test:
 *   - Layer A: the in-wrapper guard inside execCm / execCmWithContext. Drives
 *     real cm.exe against the throwaway integration workspace and confirms
 *     known stall patterns are rejected before they reach spawn.
 *   - Layer B: the standalone Bash hook script. Spawned as a child process
 *     with a Claude-Code-style stdin envelope, output asserted against the
 *     hook protocol.
 *
 * Layer A needs BPSCM_INTEGRATION_WORKSPACE for `execCmWithContext` to
 * resolve a binary + workspace root. Layer B is self-contained (the hook
 * script is pure JS that doesn't touch a workspace) but still belongs in
 * the integration tier because it crosses a process boundary.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { spawn } from 'child_process';
import * as path from 'path';
import { createIntegrationFixture, ensureFixturesRoot, IntegrationFixture } from './fixture';
import { CmGuardRejection } from '../../src/core/cmGuard';
import { execCmWithContext } from '../../src/core/cmCli';

describe('cmGuard Layer A — in-wrapper guard against real cm.exe', () => {
	let fx: IntegrationFixture;

	beforeAll(async () => {
		await ensureFixturesRoot();
	});

	beforeEach(async () => {
		fx = await createIntegrationFixture();
	});

	afterEach(async () => {
		if (fx) await fx.cleanup();
	});

	it('throws CmGuardRejection on `cm gui` instead of spawning a window', async () => {
		await expect(
			execCmWithContext(fx.context, ['gui']),
		).rejects.toBeInstanceOf(CmGuardRejection);
	});

	it('throws CmGuardRejection on a bare `cm diff` (would open GUI showing all changes)', async () => {
		await expect(
			execCmWithContext(fx.context, ['diff']),
		).rejects.toBeInstanceOf(CmGuardRejection);
	});

	it('throws CmGuardRejection on `cm history` with no path', async () => {
		await expect(
			execCmWithContext(fx.context, ['history']),
		).rejects.toBeInstanceOf(CmGuardRejection);
	});

	it('passes a properly-flagged status call through to cm.exe', async () => {
		const result = await execCmWithContext(fx.context, ['status', '--machinereadable']);
		expect(result.exitCode).toBe(0);
		// stdout shape from --machinereadable: lines start with STATUS / type-code, never freeform prose.
		const firstLine = result.stdout.split(/\r?\n/).find(l => l.length > 0);
		if (firstLine) {
			// Either a header line ("STATUS …") or a parseable status code (e.g. "CO " / "CH " / "PR ").
			expect(firstLine.length).toBeGreaterThan(0);
		}
	});

	it('skipGuard opt-out bypasses the guard (verified via a safe verb)', async () => {
		// We can't actually run `gui` even with skipGuard because it would stall the
		// test session. Instead, verify the skipGuard flow doesn't break a normal call
		// that the guard would otherwise rewrite (`status` gets --machinereadable
		// injected). With skipGuard=true, the raw `status` call runs unmodified —
		// cm.exe accepts it and produces human-readable output.
		const result = await execCmWithContext(fx.context, ['status'], undefined, { skipGuard: true });
		expect(result.exitCode).toBe(0);
		// Without --machinereadable, the output is human-readable / different. We
		// don't assert on shape — just that the call succeeded with skipGuard set.
	});

	it('rewrites a `find` call without --nototal (idempotently)', async () => {
		// Existing callers already pass --nototal; the guard injects it when missing.
		// Confirm injection doesn't break a real `find branch` call.
		const result = await execCmWithContext(fx.context, ['find', 'branch', '--format={name}']);
		expect(result.exitCode).toBe(0);
		// Without --nototal there would be a trailing "Total: N items" line that
		// breaks parsers. The guard inserts --nototal so this line should NOT appear.
		expect(result.stdout).not.toMatch(/Total: \d+ items/i);
	});
});

describe('cmGuard Layer B — Bash hook process', () => {
	const hookPath = path.resolve(__dirname, '../../scripts/cmGuardHook.js');

	/** Spawn the hook with a synthetic envelope and resolve with stdout/exit. */
	function runHook(envelope: object): Promise<{ stdout: string; exitCode: number }> {
		return new Promise((resolve, reject) => {
			const child = spawn('node', [hookPath], { stdio: ['pipe', 'pipe', 'pipe'] });
			const outChunks: Buffer[] = [];
			child.stdout.on('data', (c: Buffer) => outChunks.push(c));
			child.on('error', reject);
			child.on('close', (code) => {
				resolve({
					stdout: Buffer.concat(outChunks).toString('utf8'),
					exitCode: code ?? 0,
				});
			});
			child.stdin.write(JSON.stringify(envelope));
			child.stdin.end();
		});
	}

	function envelope(command: string): object {
		return {
			session_id: 'test-session',
			tool_name: 'Bash',
			tool_input: { command, description: '' },
		};
	}

	it('passes non-Bash tool envelopes silently', async () => {
		const r = await runHook({
			session_id: 'x',
			tool_name: 'Read',
			tool_input: { file_path: '/foo' },
		});
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toBe('');
	});

	it('passes non-cm Bash commands silently', async () => {
		const r = await runHook(envelope('git status && echo done'));
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toBe('');
	});

	it('denies `cm gui` with a permission decision', async () => {
		const r = await runHook(envelope('cm gui'));
		expect(r.exitCode).toBe(0);
		const parsed = JSON.parse(r.stdout);
		expect(parsed.hookSpecificOutput.permissionDecision).toBe('deny');
		expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain('stall');
	});

	it('denies `cm.exe diff <path>` and shows the safe-form command in the reason', async () => {
		const r = await runHook(envelope('cm.exe diff /path/to/foo'));
		expect(r.exitCode).toBe(0);
		const parsed = JSON.parse(r.stdout);
		expect(parsed.hookSpecificOutput.permissionDecision).toBe('deny');
		const reason = parsed.hookSpecificOutput.permissionDecisionReason;
		expect(reason).toContain('Safe form');
		expect(reason).toContain('--format');
		expect(reason).toContain('/path/to/foo');
	});

	it('passes a properly-formed `cm status --machinereadable`', async () => {
		const r = await runHook(envelope('cm status --machinereadable'));
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toBe('');
	});

	it('handles malformed stdin without crashing the agent flow', async () => {
		// Send raw garbage instead of JSON — the hook should exit 0 (fail-open).
		const r = await new Promise<{ exitCode: number }>((resolve) => {
			const child = spawn('node', [hookPath], { stdio: ['pipe', 'ignore', 'ignore'] });
			child.on('close', (code) => resolve({ exitCode: code ?? 0 }));
			child.stdin.write('not json {{{');
			child.stdin.end();
		});
		expect(r.exitCode).toBe(0);
	});

	it('does NOT match cm inside a quoted string', async () => {
		const r = await runHook(envelope('echo "cm diff foo"'));
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toBe('');
	});
});
