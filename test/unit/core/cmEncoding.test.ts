import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	buildCmSpawn,
	decodeCmOutput,
	isValidUtf8,
	stripBom,
	createCmStreamDecoder,
	resetCmEncodingState,
	CP_UTF8,
} from '../../../src/core/cmEncoding';

/**
 * Regression guards for GitHub issue #1 (https://github.com/Lint111/BetterPSCM/issues/1).
 *
 * cm.exe encodes stdout through the active Windows console code page, replacing
 * anything it cannot represent with `?` before Node sees a byte. 0.5.1 fixed the
 * diff view by avoiding stdout for `cm cat`; the same corruption was then
 * reported in the history graph panel (changeset owner/comment), which parses
 * `cm find changeset` output off stdout.
 *
 * These tests pin both halves of the unified fix:
 *   1. Windows spawns are wrapped so the code page is UTF-8.
 *   2. Output is decoded from raw bytes without lossy substitution.
 */

const JAPANESE = 'テスト変更: 日本語のコメント';
const MIXED = `${JAPANESE} — café 🎉 Ω`;

describe('cmEncoding — decodeCmOutput', () => {
	it('round-trips UTF-8 bytes byte-for-byte (CJK + emoji + accents + em-dash)', () => {
		const bytes = Buffer.from(MIXED, 'utf8');
		expect(decodeCmOutput(bytes)).toBe(MIXED);
	});

	it('does NOT replace non-UTF-8 bytes with U+FFFD (the lossy failure mode)', () => {
		// cp1252/latin1 `0xE9` is "é". Decoding these bytes as UTF-8 yields
		// "caf\uFFFD" and destroys the original byte. The latin1 fallback keeps
		// the character recoverable.
		const legacy = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
		const decoded = decodeCmOutput(legacy);
		expect(decoded).not.toContain('\uFFFD');
		expect(decoded).toBe('café');
	});

	it('preserves ASCII exactly (the overwhelmingly common case)', () => {
		const ascii = 'cs:42#/main#lior#2026-07-25T10:00:00Z#fix parser';
		expect(decodeCmOutput(Buffer.from(ascii, 'utf8'))).toBe(ascii);
	});

	it('strips a UTF-8 BOM so the first parsed field is not corrupted', () => {
		const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('42#/main', 'utf8')]);
		expect(decodeCmOutput(withBom)).toBe('42#/main');
	});

	it('handles empty and nullish input without throwing', () => {
		expect(decodeCmOutput(Buffer.alloc(0))).toBe('');
		expect(decodeCmOutput(undefined)).toBe('');
		expect(decodeCmOutput(null)).toBe('');
	});

	it('passes through already-decoded strings (test doubles / legacy callers)', () => {
		expect(decodeCmOutput(MIXED)).toBe(MIXED);
	});

	it('accepts a Uint8Array as well as a Buffer', () => {
		const arr = new Uint8Array(Buffer.from(JAPANESE, 'utf8'));
		expect(decodeCmOutput(arr)).toBe(JAPANESE);
	});

	it('preserves newlines and separators used by cm --format parsing', () => {
		// The changeset record format uses @@CS@@ markers, '#' separators and
		// multi-line comments — all must survive decoding intact.
		const record = `@@CS@@42#/main#開発者#2026-07-25#41#${JAPANESE}\nsecond line\r\n`;
		expect(decodeCmOutput(Buffer.from(record, 'utf8'))).toBe(record);
	});
});

describe('cmEncoding — isValidUtf8', () => {
	it('accepts valid UTF-8', () => {
		expect(isValidUtf8(Buffer.from(MIXED, 'utf8'))).toBe(true);
	});

	it('rejects lone high bytes that are not valid UTF-8', () => {
		expect(isValidUtf8(Buffer.from([0x63, 0x61, 0x66, 0xe9]))).toBe(false);
	});

	it('treats text already containing U+FFFD as damaged', () => {
		expect(isValidUtf8(Buffer.from('caf\uFFFD', 'utf8'))).toBe(false);
	});
});

describe('cmEncoding — stripBom', () => {
	it('removes a leading BOM', () => {
		expect(stripBom('\uFEFFhello')).toBe('hello');
	});
	it('leaves BOM-less text untouched', () => {
		expect(stripBom('hello')).toBe('hello');
	});
});

describe('cmEncoding — createCmStreamDecoder', () => {
	it('reassembles a multi-byte codepoint split across chunk boundaries', () => {
		// `cm update` emits progress in arbitrarily sized chunks. A naive
		// chunk.toString('utf8') corrupts any codepoint that straddles a split.
		const bytes = Buffer.from(MIXED, 'utf8');
		for (const cut of [1, 2, 3, 5, 7, 11]) {
			const d = createCmStreamDecoder();
			let out = d.write(bytes.subarray(0, cut));
			out += d.write(bytes.subarray(cut));
			out += d.end();
			expect(out, `split at byte ${cut}`).toBe(MIXED);
		}
	});

	it('reassembles across many tiny chunks (byte-at-a-time)', () => {
		const bytes = Buffer.from(JAPANESE, 'utf8');
		const d = createCmStreamDecoder();
		let out = '';
		for (const b of bytes) out += d.write(Buffer.from([b]));
		out += d.end();
		expect(out).toBe(JAPANESE);
	});

	it('strips a BOM only from the first chunk', () => {
		const d = createCmStreamDecoder();
		let out = d.write(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a', 'utf8')]));
		out += d.write(Buffer.from('b', 'utf8'));
		out += d.end();
		expect(out).toBe('ab');
	});
});

describe('cmEncoding — buildCmSpawn', () => {
	const realPlatform = process.platform;
	const setPlatform = (p: string) =>
		Object.defineProperty(process, 'platform', { value: p, configurable: true });

	beforeEach(() => resetCmEncodingState());
	afterEach(() => {
		setPlatform(realPlatform);
		resetCmEncodingState();
		vi.restoreAllMocks();
	});

	it('on non-Windows spawns cm directly with untouched args', () => {
		setPlatform('linux');
		const plan = buildCmSpawn('cm', ['find', 'changeset', '--format={comment}']);
		expect(plan.command).toBe('cm');
		expect(plan.args).toEqual(['find', 'changeset', '--format={comment}']);
	});

	it('on Windows routes through cmd.exe and a UTF-8 launcher', () => {
		setPlatform('win32');
		const plan = buildCmSpawn('C:\\Program Files\\PlasticSCM5\\client\\cm.exe', ['status']);
		expect(plan.command).toBe('cmd.exe');
		expect(plan.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
		expect(plan.args[3]).toMatch(/cm-utf8\.bat$/);
		// The binary and its args follow the launcher as ordinary argv entries,
		// so nothing has to survive cmd.exe's quoting rules.
		expect(plan.args[4]).toBe('C:\\Program Files\\PlasticSCM5\\client\\cm.exe');
		expect(plan.args[5]).toBe('status');
	});

	it('passes format strings containing cmd metacharacters through untouched', () => {
		setPlatform('win32');
		// `|` is a cmd pipe operator; it must reach cm literally. Passing args
		// as argv entries (not a concatenated command string) guarantees this.
		const fmt = '--format={path}|{status}';
		const plan = buildCmSpawn('cm.exe', ['diff', 'cs:1', 'cs:2', fmt]);
		expect(plan.args).toContain(fmt);
		expect(plan.args[plan.args.length - 1]).toBe(fmt);
	});

	it('writes a launcher that sets code page 65001 before forwarding', async () => {
		setPlatform('win32');
		const plan = buildCmSpawn('cm.exe', ['status']);
		const { readFileSync } = await import('fs');
		const body = readFileSync(plan.args[3], 'utf8');
		expect(body).toContain(`chcp ${CP_UTF8}`);
		// `%*` forwards the argument tail verbatim.
		expect(body).toContain('%*');
		// chcp's own chatter must not contaminate cm's stdout.
		expect(body).toMatch(/chcp \d+ >nul/);
	});

	it('falls back to spawning cm directly if the launcher cannot be written', async () => {
		setPlatform('win32');
		// Point the launcher dir at an existing FILE. Creating a subdirectory
		// under a regular file fails on every platform, so this exercises the
		// fallback deterministically. (Steering the temp dir via TMPDIR would
		// not work here — os.tmpdir() ignores it on Windows, which is exactly
		// how the first version of this test passed on Linux and failed on
		// Windows.)
		const { writeFileSync: realWrite, mkdtempSync, rmSync } = await import('fs');
		const { join: joinPath } = await import('path');
		const { tmpdir: realTmpdir } = await import('os');
		const scratch = mkdtempSync(joinPath(realTmpdir(), 'bpscm-enc-'));
		const blocker = joinPath(scratch, 'blocker');
		realWrite(blocker, 'not a directory');

		try {
			resetCmEncodingState(blocker);
			const plan = buildCmSpawn('cm.exe', ['status']);
			// Degraded encoding is preferable to no source control at all.
			expect(plan.command).toBe('cm.exe');
			expect(plan.args).toEqual(['status']);
		} finally {
			resetCmEncodingState();
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});
