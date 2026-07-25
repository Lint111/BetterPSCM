import { execFile, execFileSync, spawn } from 'child_process';
import { createWriteStream } from 'fs';
import { unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { log, logError } from '../util/logger';
import type { PlasticContext } from './context';
import { guardCmArgs, CmGuardRejection } from './cmGuard';
import { buildCmSpawn, decodeCmOutput, createCmStreamDecoder } from './cmEncoding';

const CM_PATH_WIN = 'C:\\Program Files\\PlasticSCM5\\client\\cm.exe';
const CM_PATH_UNIX = 'cm';

/** Environment variable that overrides cm binary detection. Used by integration
 *  tests running from WSL where neither `cm` is on PATH nor the Windows-only
 *  CM_PATH_WIN resolves from the Linux filesystem. */
const CM_PATH_ENV = 'PLASTIC_CM_PATH';

// Module-level globals — legacy state for call sites that have not yet been
// migrated to PlasticContext. New code should prefer passing a context
// explicitly via execCmWithContext / execCmToFileWithContext. See context.ts.
let cmPath: string | undefined;
let workspaceRoot: string | undefined;

const _activeChildren = new Set<import('child_process').ChildProcess>();

/**
 * Kill all active cm child processes. Used during branch switch cancellation.
 *
 * On Windows the tracked child is the `cmd.exe` UTF-8 launcher (see
 * cmEncoding.ts), not cm itself, and Windows does not propagate a kill to
 * grandchildren. Killing only the launcher would orphan a running `cm.exe`,
 * which then keeps holding workspace locks — precisely the state cancellation
 * is meant to escape. `taskkill /T` terminates the whole process tree, so the
 * real cm process dies with its launcher.
 */
export function killActiveChildren(): void {
	for (const child of _activeChildren) {
		try {
			if (process.platform === 'win32' && child.pid !== undefined) {
				// /T = tree, /F = force.
				//
				// This MUST be synchronous and MUST complete before we signal the
				// tracked child. The tracked process is the cmd.exe launcher, and
				// the real cm.exe runs as its grandchild holding the SAME inherited
				// stdio pipes. `execFile` only invokes its callback once those pipes
				// close — so killing cmd.exe first leaves cm alive holding them open,
				// and the exec promise never settles (the call hangs forever).
				// Killing the whole tree first closes every handle, after which the
				// callback fires normally.
				//
				// execFileSync throws on a non-zero exit (e.g. the process already
				// exited, or taskkill is unavailable); that is a best-effort outcome,
				// so it is swallowed by the surrounding catch. Unlike spawn(), it
				// cannot emit an unhandled 'error' event and crash the host.
				execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
					windowsHide: true,
					stdio: 'ignore',
					timeout: 5000,
				});
			}
		} catch { /* taskkill unavailable or process already gone — fall through */ }
		try {
			// Signal the tracked child directly too. On non-Windows this is the
			// only mechanism; on Windows it is a no-op when taskkill already
			// reaped the tree, and the real kill when the launcher was bypassed
			// (buildCmSpawn's write-failure fallback) or taskkill was missing.
			child.kill('SIGTERM');
		} catch { /* already exited */ }
	}
	_activeChildren.clear();
}

/**
 * Set the workspace root for cm commands.
 */
export function setCmWorkspaceRoot(root: string): void {
	workspaceRoot = root;
}

/**
 * Probe for a working cm binary. Pure: returns the discovered path without
 * touching module-level state. Used by context construction and by the
 * module-level `detectCm()` which caches the result.
 * Resolution order:
 *   1. PLASTIC_CM_PATH env var (explicit override)
 *   2. Platform default (CM_PATH_WIN on Windows, `cm` on other platforms)
 *   3. The other fallback
 */
export async function probeCmBinary(): Promise<string | undefined> {
	const envOverride = process.env[CM_PATH_ENV];
	const candidates: string[] = [];
	if (envOverride) candidates.push(envOverride);
	if (process.platform === 'win32') {
		candidates.push(CM_PATH_WIN, CM_PATH_UNIX);
	} else {
		candidates.push(CM_PATH_UNIX, CM_PATH_WIN);
	}

	for (const candidate of candidates) {
		try {
			const result = await execCmRaw(candidate, ['version']);
			if (result.exitCode === 0) {
				log(`Found cm CLI at "${candidate}": ${result.stdout.trim()}`);
				return candidate;
			}
		} catch {
			// Try next candidate
		}
	}

	log('cm CLI not found');
	return undefined;
}

/**
 * Detect the cm CLI binary and cache the result in module state.
 * Legacy entry point for call sites that rely on module-level cmPath.
 * New code should prefer `probeCmBinary()` + explicit PlasticContext.
 */
export async function detectCm(): Promise<string | undefined> {
	if (cmPath) return cmPath;
	cmPath = await probeCmBinary();
	return cmPath;
}

/**
 * Reset all module-level cm state: cached binary path AND workspace root.
 * Used by tests that need to start from a clean slate and by integration
 * tests that force re-detection after changing PLASTIC_CM_PATH.
 *
 * Does not kill active child processes — use `killActiveChildren()` for that.
 */
export function resetCmState(): void {
	cmPath = undefined;
	workspaceRoot = undefined;
}

/**
 * Deprecated alias for `resetCmState`. Kept for backwards compatibility with
 * existing call sites; new code should use `resetCmState` which communicates
 * the full scope of the reset.
 * @deprecated Use resetCmState instead.
 */
export function resetCmPath(): void {
	resetCmState();
}

/**
 * Check if cm CLI is available.
 */
export function isCmAvailable(): boolean {
	return !!cmPath;
}

/**
 * Get the workspace root path (for stripping absolute paths from cm output).
 */
export function getCmWorkspaceRoot(): string | undefined {
	return workspaceRoot;
}

/**
 * Options for `execCm` / `execCmWithContext` / `execCmToFile*`. Currently the
 * only knob is `skipGuard`, an escape hatch for callers that intentionally
 * want to bypass the headless-safety guard. Default is to run the guard in
 * strict mode — see `src/core/cmGuard.ts`.
 */
export interface ExecCmOptions {
	skipGuard?: boolean;
}

/**
 * Execute a cm CLI command and return parsed output.
 * Use maxBuffer for commands that may return large output (e.g. cm cat on big files).
 *
 * Reads cm binary path and cwd from module-level globals (`cmPath`,
 * `workspaceRoot`). For call sites that have migrated to PlasticContext,
 * prefer `execCmWithContext` which bypasses module state entirely.
 *
 * Args are passed through the headless guard (`guardCmArgs`) in strict mode
 * before spawn. Pass `options.skipGuard = true` to bypass — only use this
 * if you genuinely need the raw form and accept the GUI-stall risk.
 */
export async function execCm(args: string[], maxBuffer?: number, options?: ExecCmOptions): Promise<CmResult> {
	if (!cmPath) {
		throw new Error('cm CLI not available');
	}
	const finalArgs = applyGuard(args, options);
	return execCmRaw(cmPath, finalArgs.map(toCmArg), maxBuffer);
}

/**
 * Context-aware variant of `execCm`. Uses the binary and workspace root from
 * the supplied PlasticContext, never touching module-level state. Safe to
 * call with different contexts concurrently — each call operates on its own
 * workspace.
 */
export async function execCmWithContext(
	ctx: PlasticContext,
	args: string[],
	maxBuffer?: number,
	options?: ExecCmOptions,
): Promise<CmResult> {
	const finalArgs = applyGuard(args, options);
	return execCmRaw(ctx.cmPath, finalArgs.map(toCmArg), maxBuffer, ctx.workspaceRoot);
}

/**
 * Run the headless-safety guard on `args` and return the final argv to spawn.
 * Throws `CmGuardRejection` when the guard refuses the call entirely. Logs a
 * one-line audit entry on rewrite so we can spot unexpected injections.
 *
 * Centralised here so both the buffered and streaming exec paths share one
 * enforcement point — if future call sites are added they automatically get
 * the same protection.
 */
function applyGuard(args: string[], options: ExecCmOptions | undefined): string[] {
	if (options?.skipGuard) {
		return args;
	}
	const decision = guardCmArgs(args, 'strict');
	if (decision.action === 'reject') {
		throw new CmGuardRejection(decision);
	}
	if (decision.action === 'rewrite') {
		const added = decision.addedFlags?.length ? ` added=${decision.addedFlags.join(',')}` : '';
		const stripped = decision.strippedFlags?.length ? ` stripped=${decision.strippedFlags.join(',')}` : '';
		log(`[cmGuard]${added}${stripped} reason="${decision.reason ?? ''}"`);
	}
	return decision.args;
}

/**
 * Translate a single cm CLI argument.
 *
 * When cm.exe runs on Windows but the MCP client (e.g. Claude Code under WSL)
 * passes WSL-style paths like "/mnt/c/Foo/bar.cs", cm rejects them because the
 * Windows binary cannot resolve `/mnt/c` to a workspace. Rewrite those to
 * Windows form ("C:\Foo\bar.cs") before handing off to cm. Non-path args and
 * flags are returned untouched.
 */
export function toCmArg(arg: string): string {
	if (process.platform !== 'win32') return arg;
	// Match "/mnt/<letter>" or "/mnt/<letter>/..."
	const m = /^\/mnt\/([a-zA-Z])(\/.*)?$/.exec(arg);
	if (!m) return arg;
	const drive = m[1].toUpperCase();
	const rest = (m[2] ?? '').replace(/\//g, '\\');
	return `${drive}:${rest}`;
}

export interface CmResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

/**
 * Stream cm cat output to a temp file — no memory buffer limit.
 * Use for large files (.unity, .prefab, .asset, .scene, etc.)
 * Returns the temp file path on success, undefined on failure.
 *
 * Reads cm binary path and cwd from module-level globals. For call sites
 * that have migrated to PlasticContext, prefer `execCmToFileWithContext`.
 *
 * Args run through the headless guard in strict mode before spawn; see
 * `execCm` for the `skipGuard` opt-out.
 */
export async function execCmToFile(args: string[], options?: ExecCmOptions): Promise<string | undefined> {
	if (!cmPath) {
		throw new Error('cm CLI not available');
	}
	const finalArgs = applyGuard(args, options);
	return execCmToFileRaw(cmPath, finalArgs, workspaceRoot);
}

/**
 * Context-aware variant of `execCmToFile`. Uses the binary and workspace root
 * from the supplied PlasticContext, never touching module-level state.
 */
export async function execCmToFileWithContext(
	ctx: PlasticContext,
	args: string[],
	options?: ExecCmOptions,
): Promise<string | undefined> {
	const finalArgs = applyGuard(args, options);
	return execCmToFileRaw(ctx.cmPath, finalArgs, ctx.workspaceRoot);
}

/**
 * Shared implementation of execCmToFile that accepts explicit binary and cwd
 * arguments. Both the module-level `execCmToFile` and the context-aware
 * variant delegate here.
 */
function execCmToFileRaw(
	binary: string,
	args: string[],
	cwd: string | undefined,
): Promise<string | undefined> {
	const tempPath = join(tmpdir(), `plastic-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
	return new Promise((resolve) => {
		// NOTE: deliberately NOT routed through the UTF-8 launcher.
		// This path only ever runs `cm cat --raw`, which streams raw FILE bytes
		// (including binary assets — .png, .fbx, .unity). Those bytes are piped
		// straight to disk without decoding, so they never pass through the
		// console encoder that corrupts text output, and forcing a code page
		// here could only risk perturbing binary content. Text-encoding
		// correctness for revision content is handled separately by
		// `catRevision`'s `cm cat --file=<temp>` strategy (GitHub issue #1).
		const proc = spawn(binary, args.map(toCmArg), {
			cwd,
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, ...CM_HEADLESS_ENV },
		});
		const out = createWriteStream(tempPath);
		proc.stdout.pipe(out);
		const stderrChunks: Buffer[] = [];
		proc.stderr.on('data', (chunk: Buffer) => { stderrChunks.push(chunk); });
		proc.on('close', (code) => {
			out.end();
			if (code === 0) {
				resolve(tempPath);
			} else {
				log(`[execCmToFile] failed (exit ${code}): ${decodeCmOutput(Buffer.concat(stderrChunks))}`);
				unlink(tempPath).catch(() => {});
				resolve(undefined);
			}
		});
		proc.on('error', (err) => {
			out.end();
			log(`[execCmToFile] spawn error: ${err.message}`);
			unlink(tempPath).catch(() => {});
			resolve(undefined);
		});
	});
}

/**
 * Stream cm output and invoke `onLine` for every full stdout line as cm emits
 * it. Resolves to the same `CmResult` shape the buffered exec returns, with
 * the final aggregated stdout / stderr / exitCode.
 *
 * Y3 (0.5.3): added so the UI can show per-file progress during long-running
 * commands like `cm update`. The buffered exec path resolves only after cm
 * exits — by that point the spinner has been spinning for minutes with no
 * indication of what's happening. With this variant, every emitted line
 * fires the callback so a withProgress.report({ message }) call lands in
 * roughly real time.
 *
 * Lines are split on `\n` (CRLF tolerated); partial lines are buffered
 * until the next newline arrives or the process exits. Callback failures
 * are swallowed so a buggy reporter can't crash the cm wrapper.
 */
export async function execCmStreaming(
	args: string[],
	onLine: (line: string) => void,
	maxBuffer?: number,
	options?: ExecCmOptions,
): Promise<CmResult> {
	if (!cmPath) {
		throw new Error('cm CLI not available');
	}
	const finalArgs = applyGuard(args, options);
	return execCmStreamingRaw(cmPath, finalArgs.map(toCmArg), onLine, maxBuffer);
}

/**
 * Context-aware variant of `execCmStreaming`. Uses the binary + cwd from
 * the supplied PlasticContext instead of module-level globals.
 */
export async function execCmStreamingWithContext(
	ctx: PlasticContext,
	args: string[],
	onLine: (line: string) => void,
	maxBuffer?: number,
	options?: ExecCmOptions,
): Promise<CmResult> {
	const finalArgs = applyGuard(args, options);
	return execCmStreamingRaw(ctx.cmPath, finalArgs.map(toCmArg), onLine, maxBuffer, ctx.workspaceRoot);
}

function execCmStreamingRaw(
	binary: string,
	args: string[],
	onLine: (line: string) => void,
	_maxBuffer: number | undefined,
	cwdOverride?: string,
): Promise<CmResult> {
	return new Promise((resolve, reject) => {
		const effectiveCwd = cwdOverride ?? workspaceRoot;
		// Same UTF-8 launcher as the buffered path — see cmEncoding.ts.
		const spawnPlan = buildCmSpawn(binary, args);
		const proc = spawn(spawnPlan.command, spawnPlan.args, {
			cwd: effectiveCwd,
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, ...CM_HEADLESS_ENV },
		});
		let stdoutBuf = '';
		// Keep the raw bytes so the final aggregate can be decoded with full
		// whole-stream knowledge (UTF-8 validity is not a per-chunk property).
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		// Per-line callbacks need text immediately, so they use an incremental
		// decoder that holds partial multi-byte sequences across chunk
		// boundaries. A plain chunk.toString('utf8') would corrupt any
		// codepoint split across two reads.
		const lineDecoder = createCmStreamDecoder();

		proc.stdout.on('data', (chunk: Buffer) => {
			stdoutChunks.push(chunk);
			stdoutBuf += lineDecoder.write(chunk);
			let idx: number;
			while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
				const line = stdoutBuf.slice(0, idx).replace(/\r$/, '');
				stdoutBuf = stdoutBuf.slice(idx + 1);
				try { onLine(line); } catch { /* swallow — never crash the wrapper */ }
			}
		});
		proc.stderr.on('data', (chunk: Buffer) => { stderrChunks.push(chunk); });

		proc.on('close', (code) => {
			// Flush any bytes the decoder was still holding, then emit the
			// trailing partial line so single-line outputs aren't lost.
			stdoutBuf += lineDecoder.end();
			if (stdoutBuf.length > 0) {
				try { onLine(stdoutBuf.replace(/\r$/, '')); } catch { /* ignore */ }
			}
			resolve({
				stdout: decodeCmOutput(Buffer.concat(stdoutChunks)),
				stderr: decodeCmOutput(Buffer.concat(stderrChunks)),
				exitCode: code ?? 0,
			});
		});
		proc.on('error', (err) => {
			reject(err);
		});
	});
}

/**
 * Environment variables that force cm CLI into headless mode.
 *
 * Note (2026-05-21): The mergetool spawn during `cm merge` is NOT actually
 * suppressed by these env vars or by `--nointeractiveresolution`. Plastic
 * launches the externally-registered mergetool (defined in
 * `~/AppData/Local/plastic4/client.conf`) as a child process whenever it
 * encounters an unresolvable conflict, and we have no portable way to
 * disable that from outside the install config. The safe path is to AVOID
 * the conflict-resolution code path entirely — see executeMerge's
 * preview-first guard. These env vars are kept as defense-in-depth for the
 * `cm diff` GUI path (which they may help with).
 */
const CM_HEADLESS_ENV: Record<string, string> = {
	PLASTICSCM_MERGETOOL: 'none',
	PLASTICSCM_DIFFTOOL: 'none',
	PLASTIC_NO_GUI: '1',
};

function execCmRaw(
	binary: string,
	args: string[],
	maxBuffer?: number,
	cwdOverride?: string,
): Promise<CmResult> {
	return new Promise((resolve, reject) => {
		const opts: {
			cwd?: string;
			windowsHide?: boolean;
			maxBuffer?: number;
			env?: NodeJS.ProcessEnv;
			encoding: 'buffer';
		} = {
			windowsHide: true,
			// Merge headless env vars with the current process environment
			env: { ...process.env, ...CM_HEADLESS_ENV },
			// Capture RAW BYTES, never a pre-decoded string. Letting execFile
			// decode would bake in a UTF-8 assumption that silently replaces
			// any non-UTF-8 byte with U+FFFD — unrecoverable. We decode
			// explicitly below via decodeCmOutput. See cmEncoding.ts.
			encoding: 'buffer',
		};
		// Explicit override (from PlasticContext) takes precedence over the
		// module-level workspaceRoot so scoped calls don't leak each other's cwd.
		const effectiveCwd = cwdOverride ?? workspaceRoot;
		if (effectiveCwd) {
			opts.cwd = effectiveCwd;
		}
		if (maxBuffer) {
			opts.maxBuffer = maxBuffer;
		}
		// Route through the UTF-8 launcher on Windows so cm stops substituting
		// `?` for characters outside the active console code page.
		const spawnPlan = buildCmSpawn(binary, args);
		const child = execFile(spawnPlan.command, spawnPlan.args, opts, (err, stdout, stderr) => {
			_activeChildren.delete(child);
			// stdout/stderr are Buffers here (encoding: 'buffer'); decode them
			// deliberately so multi-byte text survives intact.
			const outText = decodeCmOutput(stdout as unknown as Buffer);
			const errText = decodeCmOutput(stderr as unknown as Buffer);
			if (err && ((err as any).killed || (err as any).signal === 'SIGTERM')) {
				resolve({ stdout: outText, stderr: errText, exitCode: 1 });
				return;
			}
			if (err && !('code' in err)) {
				reject(err);
				return;
			}
			resolve({
				stdout: outText,
				stderr: errText,
				exitCode: (err as any)?.code ?? 0,
			});
		});
		// Close stdin immediately. execFile defaults to a piped stdin that no
		// one writes to; cm commands like `switch` and `update` will block
		// indefinitely if they try to read a confirmation prompt from it.
		// Sending EOF makes cm fall through to its non-interactive path.
		child.stdin?.end();
		_activeChildren.add(child);
	});
}
