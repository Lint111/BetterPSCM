import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
	execCmWithContext,
	execCmStreamingWithContext,
	killActiveChildren,
} from '../../../src/core/cmCli';
import { createPlasticContext, type PlasticContext } from '../../../src/core/context';

/**
 * End-to-end guard for the cm output-encoding fix (GitHub issue #1 and its
 * 2026-07-23 history-graph follow-up).
 *
 * The other unit tests mock `cmCli` wholesale, so the spawn/decode layer itself
 * has no coverage. These tests drive the REAL `execCm` / `execCmStreaming`
 * against a stand-in "cm" that emits UTF-8 bytes, proving that text survives
 * the full path: spawn → capture → decode → CmResult.stdout.
 *
 * A Node script stands in for cm.exe. It writes raw bytes to stdout, which is
 * exactly what cm does; the point under test is our capture and decode, which
 * is binary-identical regardless of which program produced the bytes.
 */

const JAPANESE = 'テスト変更: 日本語のコメント';
const MIXED = `${JAPANESE} — café 🎉`;

let scratch: string;
let fakeCm: string;
let ctx: PlasticContext;

beforeAll(async () => {
	scratch = mkdtempSync(join(tmpdir(), 'bpscm-cmcli-'));
	fakeCm = join(scratch, 'fake-cm.js');
	// Emits a cm-style changeset record with non-ASCII owner and comment,
	// mirroring `cm find changeset --format=@@CS@@{changesetid}#…#{comment}`
	// — the exact query behind the history graph panel.
	writeFileSync(
		fakeCm,
		[
			'const rec = "@@CS@@42#/main#' + JAPANESE + '#2026-07-25#41#' + MIXED + '\\n";',
			'process.stdout.write(Buffer.from(rec, "utf8"));',
			'',
		].join('\n'),
		'utf8',
	);
	// Use the context-aware exec variants so the binary is supplied explicitly
	// and no `cm version` probe is needed: `node <script>` stands in for cm.
	ctx = createPlasticContext({ workspaceRoot: scratch, cmPath: process.execPath });
});

afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

describe('cmCli — output encoding (end to end)', () => {
	it('execCm preserves non-ASCII changeset owner and comment', async () => {
		// `skipGuard` because the argv is a bare script path, not a cm verb.
		const result = await execCmWithContext(ctx, [fakeCm], undefined, { skipGuard: true });
		expect(result.exitCode).toBe(0);
		// The pre-fix behavior turned these into `?` (code-page substitution) or
		// U+FFFD (lossy UTF-8 decode). Both must be absent.
		expect(result.stdout).not.toContain('�');
		expect(result.stdout).toContain(JAPANESE);
		expect(result.stdout).toContain(MIXED);
	});

	it('execCm output parses into intact fields with the real record separators', async () => {
		const result = await execCmWithContext(ctx, [fakeCm], undefined, { skipGuard: true });
		const record = result.stdout.split('@@CS@@')[1];
		const parts = record.split('#');
		expect(parts[0]).toBe('42');
		expect(parts[1]).toBe('/main');
		expect(parts[2]).toBe(JAPANESE);            // {owner}
		expect(parts.slice(5).join('#').trim()).toBe(MIXED); // {comment}
	});

	it('execCm does not mangle legacy (non-UTF-8) code-page bytes into U+FFFD', async () => {
		// Not every cm/Windows combination can be coerced to CP 65001. When cm
		// emits legacy code-page bytes, capturing stdout as a pre-decoded UTF-8
		// STRING replaces each undecodable byte with U+FFFD and destroys it
		// irrecoverably. Capturing bytes and decoding deliberately keeps the
		// text usable — which matters beyond display: `deleteLabel` feeds a
		// name parsed from stdout straight back into `cm label delete`.
		const legacy = join(scratch, 'legacy-cm.js');
		writeFileSync(
			legacy,
			// 0xE9 is "é" in cp1252/latin1 and is NOT valid standalone UTF-8.
			'process.stdout.write(Buffer.from([0x63, 0x61, 0x66, 0xE9]));\n',
			'utf8',
		);
		const result = await execCmWithContext(ctx, [legacy], undefined, { skipGuard: true });
		expect(result.exitCode).toBe(0);
		expect(result.stdout).not.toContain('�');
		expect(result.stdout).toBe('café');
	});

	it('execCmStreaming delivers intact non-ASCII lines to the per-line callback', async () => {
		const lines: string[] = [];
		const result = await execCmStreamingWithContext(ctx, [fakeCm], l => lines.push(l), undefined, {
			skipGuard: true,
		});
		expect(result.exitCode).toBe(0);
		expect(lines.join('')).toContain(JAPANESE);
		expect(lines.join('')).not.toContain('�');
		// The aggregate must match what the callbacks saw.
		expect(result.stdout).toContain(MIXED);
	});

	it('killActiveChildren settles an in-flight cm call instead of hanging', async () => {
		// Branch-switch cancellation relies on this.
		//
		// On Windows the tracked process is the cmd.exe launcher and the real cm
		// runs as its grandchild, holding the SAME inherited stdio pipes.
		// `execFile` only calls back once those pipes close, so killing just the
		// launcher leaves the exec promise pending forever — the call hangs and
		// the UI spinner never stops. killActiveChildren therefore kills the
		// whole process tree, synchronously, BEFORE signalling the tracked child.
		//
		// The promise is raced against a bounded timeout so a regression reports
		// a clear assertion failure rather than stalling the whole suite.
		const sleeper = join(scratch, 'sleep-cm.js');
		writeFileSync(sleeper, 'setTimeout(() => {}, 60000);\n', 'utf8');
		const pending = execCmWithContext(ctx, [sleeper], undefined, { skipGuard: true })
			.then(r => ({ settled: true as const, r }))
			.catch(() => ({ settled: true as const, r: undefined }));
		// Give the child a moment to actually spawn before cancelling.
		await new Promise(r => setTimeout(r, 250));
		killActiveChildren();

		const outcome = await Promise.race([
			pending,
			new Promise<{ settled: false }>(r => setTimeout(() => r({ settled: false }), 10000)),
		]);
		// The exact exit code/signal is OS-dependent; what matters is that the
		// call comes back at all rather than leaking a pending promise.
		expect(outcome.settled, 'exec promise never settled after killActiveChildren').toBe(true);
	}, 20000);

	it('execCmStreaming reassembles codepoints split across stdout writes', async () => {
		// Emit one byte at a time with flushes, forcing multi-byte codepoints to
		// straddle chunk boundaries — the case a naive chunk.toString('utf8')
		// silently corrupts.
		const dribble = join(scratch, 'dribble-cm.js');
		writeFileSync(
			dribble,
			[
				'const b = Buffer.from(' + JSON.stringify(JAPANESE + '\n') + ', "utf8");',
				'let i = 0;',
				'(function tick() {',
				'  if (i >= b.length) return;',
				'  process.stdout.write(b.subarray(i, i + 1));',
				'  i++;',
				'  setTimeout(tick, 0);',
				'})();',
				'',
			].join('\n'),
			'utf8',
		);
		const lines: string[] = [];
		const result = await execCmStreamingWithContext(ctx, [dribble], l => lines.push(l), undefined, {
			skipGuard: true,
		});
		expect(result.exitCode).toBe(0);
		expect(lines[0]).toBe(JAPANESE);
		expect(result.stdout).not.toContain('�');
	});
});
