/**
 * Encoding-safe capture of `cm` CLI output.
 *
 * ## The bug this exists to prevent
 *
 * `cm.exe` writes its stdout through the **active Windows console code page**.
 * Any character that does not exist in that code page is replaced with `?`
 * *inside cm.exe*, before a single byte reaches Node. On a typical Windows
 * install the redirected code page is 850 or 1252 — neither can represent
 * Japanese, Chinese, Korean, Cyrillic, or even some accented Latin. The text is
 * destroyed at the source, so no amount of clever decoding on our side can
 * recover it.
 *
 * Measured on a stock Windows box (a .NET console app printing `変更 café`):
 *   without a code-page override → bytes `63 63 20 63 61 66 82`  ("?? caf\x82")
 *   with `chcp 65001` first      → bytes `E5A48A E69BB4 20 636166 C3A9` ("変更 café")
 *
 * A second, independent defect stacks on top: capturing that output as a JS
 * *string* forces Node to decode the bytes with a fixed assumption. Decoding
 * legacy code-page bytes as UTF-8 is lossy AND irreversible — cp1252 `0xE9`
 * ("é") decodes to U+FFFD and the original byte is gone.
 *
 * GitHub issue #1 first hit this in the diff view. It was fixed in 0.5.1 for
 * `cm cat` only, by sidestepping stdout entirely (`cm cat --file=<temp>`, which
 * uses cm's own File I/O). Every *other* cm command still parsed text off
 * stdout, so the same corruption resurfaced in the history graph panel
 * (changeset `{owner}` / `{comment}`) — reported on the same issue on
 * 2026-07-23. Blame `{content}`, file paths, branch names, label names, lock
 * owners and code-review titles are all affected by the identical mechanism.
 *
 * ## The two-part fix
 *
 * Both halves are required; either one alone leaves the bug half-present.
 *
 * 1. **Make cm emit UTF-8** — {@link buildCmSpawn} runs cm on Windows through a
 *    tiny generated launcher batch file that does `chcp 65001` and then
 *    forwards to cm via `%*`. The code page must be set in the *same* command
 *    session as cm: it is a per-console-session property, and setting it from a
 *    separate process has no effect on later siblings (verified).
 *
 *    Why a batch file rather than `cmd /c "chcp 65001 && cm …"`? Because the
 *    inline form requires every argument to survive cmd's quoting rules, and
 *    cm's `--format={path}|{status}` strings contain `|`, which cmd treats as a
 *    pipe. Forwarding with `%*` keeps the arguments in Node's normal argv array
 *    — they are quoted by the OS layer exactly as they would be without the
 *    wrapper. This also stays correct when Node itself runs under WSL, where
 *    the interop layer rewrites embedded quotes.
 *
 * 2. **Decode deliberately, never implicitly** — capture raw bytes
 *    (`encoding: 'buffer'` / raw `Buffer` chunks) and run them through
 *    {@link decodeCmOutput}, which prefers strict UTF-8 and falls back to
 *    latin1 only when the bytes are provably not UTF-8. Because we hold the
 *    bytes, that fallback is lossless rather than a field of U+FFFD.
 *
 * Non-Windows platforms already speak UTF-8 end to end, so the launcher is
 * Windows-only; the byte-accurate decode applies everywhere.
 */

import { writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { StringDecoder } from 'string_decoder';

/** Windows code page identifier for UTF-8. */
export const CP_UTF8 = 65001;

/**
 * Contents of the launcher batch file.
 *
 * `chcp` output is discarded so it can never contaminate cm's stdout, and
 * `%*` forwards the full argument tail verbatim. CRLF line endings because
 * cmd.exe is not reliable with bare LF in batch files.
 */
const LAUNCHER_BODY = ['@echo off', `chcp ${CP_UTF8} >nul`, '%*', ''].join('\r\n');

/** Cached launcher path — written once per process, reused for every spawn. */
let launcherPath: string | undefined;

/**
 * Directory the launcher is written into. Defaults to the OS temp dir; tests
 * override it to exercise the write-failure fallback deterministically on
 * every platform (env vars like TMPDIR are POSIX-only, so steering the temp
 * dir that way silently does nothing on Windows).
 */
let launcherDir: string | undefined;

/**
 * Create (or reuse) the UTF-8 launcher batch file and return its path.
 * Returns `undefined` if it cannot be written, so callers fall back to spawning
 * cm directly — degraded encoding is far better than no source control.
 */
function ensureLauncher(): string | undefined {
	if (launcherPath) return launcherPath;
	try {
		const dir = join(launcherDir ?? tmpdir(), 'bpscm');
		mkdirSync(dir, { recursive: true });
		const path = join(dir, 'cm-utf8.bat');
		// Rewritten every process start: cheap, and self-heals a truncated or
		// stale file left behind by an earlier crash.
		writeFileSync(path, LAUNCHER_BODY, 'ascii');
		launcherPath = path;
		return path;
	} catch {
		return undefined;
	}
}

/**
 * Test seam: forget the cached launcher so the next call rewrites it.
 * Pass `dir` to redirect where the launcher is written (used to simulate an
 * unwritable location); omit it to restore the default OS temp dir.
 */
export function resetCmEncodingState(dir?: string): void {
	launcherPath = undefined;
	launcherDir = dir;
}

/**
 * Build the `(command, args)` pair to spawn so that cm emits UTF-8.
 *
 * On Windows this becomes `cmd.exe /d /s /c <launcher.bat> <binary> <args…>`,
 * which sets the console code page to UTF-8 before handing off to cm.
 * Everywhere else the command is returned untouched.
 *
 * Argument values are never string-concatenated into a shell command, so paths
 * with spaces and format strings containing `|` need no escaping.
 */
export function buildCmSpawn(
	binary: string,
	args: string[],
): { command: string; args: string[] } {
	if (process.platform !== 'win32') {
		return { command: binary, args };
	}
	const launcher = ensureLauncher();
	if (!launcher) {
		return { command: binary, args };
	}
	return { command: 'cmd.exe', args: ['/d', '/s', '/c', launcher, binary, ...args] };
}

/**
 * Decode raw cm output bytes to a string without losing information.
 *
 * Strategy:
 *   - Empty input short-circuits to `''`.
 *   - Strict UTF-8 first. With the launcher in place this is what cm actually
 *     emits, and it is also correct on Linux/macOS.
 *   - If the bytes are not valid UTF-8 (an older cm build, a code page we could
 *     not override, or genuinely legacy content), fall back to latin1. latin1
 *     is a total function over bytes — every byte maps to exactly one
 *     codepoint — so ASCII stays correct and no byte is silently replaced with
 *     U+FFFD. That keeps path matching and round-tripping working instead of
 *     failing on a mangled string.
 *
 * A UTF-8 BOM, if present, is stripped: cm occasionally prefixes one under
 * CP 65001 and it would otherwise corrupt the first parsed field.
 */
export function decodeCmOutput(bytes: Buffer | Uint8Array | string | undefined | null): string {
	if (bytes === undefined || bytes === null) return '';
	// Tolerate already-decoded strings so callers (and test doubles) that hand
	// back plain strings keep working unchanged.
	if (typeof bytes === 'string') return stripBom(bytes);
	if (bytes.length === 0) return '';
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	const text = isValidUtf8(buf) ? buf.toString('utf8') : buf.toString('latin1');
	return stripBom(text);
}

/** Remove a leading UTF-8 BOM (U+FEFF) if present. */
export function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Strict UTF-8 validity check.
 *
 * `Buffer.toString('utf8')` never throws — it substitutes U+FFFD — so validity
 * has to be tested separately to know whether the decode would have been lossy.
 * Re-encoding the decoded string and comparing byte length is the cheap,
 * dependency-free way to detect substitution: any replacement changes the
 * length unless the input already contained a literal U+FFFD, which we treat as
 * "not UTF-8" anyway since it means the text was already damaged.
 */
export function isValidUtf8(buf: Buffer): boolean {
	const decoded = buf.toString('utf8');
	if (decoded.includes('�')) return false;
	return Buffer.byteLength(decoded, 'utf8') === buf.length;
}

/**
 * Incremental decoder for streamed cm output.
 *
 * A naive `chunk.toString('utf8')` per chunk corrupts any multi-byte codepoint
 * that straddles a chunk boundary — a real hazard for `cm update`, whose
 * per-file progress lines arrive in arbitrarily sized pieces. `StringDecoder`
 * holds the incomplete tail until the continuation bytes arrive.
 *
 * Whole-stream UTF-8 validity cannot be judged incrementally, so streaming
 * callers that also need the aggregate should decode the collected bytes with
 * {@link decodeCmOutput} at the end — see `execCmStreamingRaw`. The per-line
 * callbacks use this decoder so progress text stays correct in the common
 * (UTF-8) case.
 */
export function createCmStreamDecoder(): { write(chunk: Buffer): string; end(): string } {
	const decoder = new StringDecoder('utf8');
	let sawFirstChunk = false;
	return {
		write(chunk: Buffer): string {
			const out = decoder.write(chunk);
			if (!sawFirstChunk) {
				sawFirstChunk = true;
				return stripBom(out);
			}
			return out;
		},
		end(): string {
			return decoder.end();
		},
	};
}
