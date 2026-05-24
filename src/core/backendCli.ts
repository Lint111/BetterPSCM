import {
	execCm,
	execCmToFile,
	execCmStreaming,
	execCmStreamingWithContext,
	execCmWithContext,
	execCmToFileWithContext,
	getCmWorkspaceRoot,
} from './cmCli';
import { readFile, unlink, mkdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { log } from '../util/logger';
import { normalizePath, wslToWindowsPath } from '../util/path';
import { detectWorkspace, hasPlasticWorkspace } from '../util/plasticDetector';
import type { PlasticBackend } from './backend';
import type { PlasticContext } from './context';
import type {
	StatusResult,
	CheckinResult,
	NormalizedChange,
	StatusChangeType,
	BranchInfo,
	ChangesetInfo,
	ChangesetDiffItem,
	UpdateResult,
	CodeReviewInfo,
	ReviewCommentInfo,
	ReviewCommentType,
	ReviewerInfo,
	CreateReviewParams,
	CreateCommentParams,
	ReviewStatus,
	LabelInfo,
	CreateLabelParams,
	FileHistoryEntry,
	BlameLine,
	MergeReport,
	MergeResult,
	MergeLink,
	MergeStrategy,
	MergeContributors,
	AbortMergeResult,
	WorkcopyDiff,
	WorkcopyDiffAgainst,
	LockRuleInfo,
	LockInfo,
} from './types';
import { NotSupportedError } from './types';
import { parseMergePreview, parseMergeExecute, MergeParseError } from './mergeParser';
import { writePendingMerge, readPendingMerge, clearPendingMerge } from './pendingMergeStore';
import { buildMergeUnityReimportWarning } from './destructiveOps';
import { findProtectedPathViolations } from '../util/protectedPaths';

const CM_CHANGE_TYPE_MAP: Record<string, StatusChangeType> = {
	PR: 'private',
	AD: 'added',
	CO: 'checkedOut',
	CH: 'changed',
	DE: 'deleted',
	LD: 'locallyDeleted',
	MV: 'moved',
	RP: 'replaced',
	CP: 'copied',
	IG: 'ignored',
	HD: 'changed',
};

/**
 * PlasticBackend implementation using the local `cm` CLI executable.
 * Handles all workspace-level operations by shelling out to the cm command.
 *
 * Optionally accepts a PlasticContext — when provided, every internal cm
 * invocation runs scoped to that context rather than the module-level
 * cmPath/workspaceRoot globals. This is what enables parallel workspaces
 * and isolated integration tests.
 */
export class CliBackend implements PlasticBackend {
	readonly name = 'cm CLI';

	constructor(private readonly ctx?: PlasticContext) {}

	/**
	 * Run a cm command — routes through the instance context when present,
	 * falls back to the module-level execCm otherwise. Avoids passing
	 * `undefined` as the maxBuffer arg so vi.fn() call assertions in unit
	 * tests that don't care about buffer sizing still match exactly.
	 *
	 * `options.skipGuard` bypasses the C1 headless guard for the rare call
	 * site that knows what it's doing (e.g. catRevision passes `--file=`
	 * which the guard's diff/cat rules don't recognize, and the call is
	 * already known-safe).
	 */
	private _execCm(args: string[], maxBuffer?: number, options?: { skipGuard?: boolean }) {
		if (this.ctx) {
			if (maxBuffer !== undefined) {
				return options
					? execCmWithContext(this.ctx, args, maxBuffer, options)
					: execCmWithContext(this.ctx, args, maxBuffer);
			}
			return options
				? execCmWithContext(this.ctx, args, undefined, options)
				: execCmWithContext(this.ctx, args);
		}
		if (maxBuffer !== undefined) {
			return options ? execCm(args, maxBuffer, options) : execCm(args, maxBuffer);
		}
		return options ? execCm(args, undefined, options) : execCm(args);
	}

	/** Stream cm cat output to a temp file — context-aware variant. */
	private _execCmToFile(args: string[]) {
		return this.ctx
			? execCmToFileWithContext(this.ctx, args)
			: execCmToFile(args);
	}

	/**
	 * Stream cm output line-by-line, invoking `onLine` as each newline lands.
	 * Used for long-running commands where the UI wants per-step progress
	 * (Y3 — `cm update` per-file updates).
	 */
	private _execCmStreaming(args: string[], onLine: (line: string) => void) {
		return this.ctx
			? execCmStreamingWithContext(this.ctx, args, onLine)
			: execCmStreaming(args, onLine);
	}

	/** Return the workspace root for this backend instance. */
	private _workspaceRoot(): string | undefined {
		return this.ctx?.workspaceRoot ?? getCmWorkspaceRoot();
	}

	async getStatus(
		showPrivate: boolean,
		options?: { includeRecentMerge?: boolean },
	): Promise<StatusResult> {
		const result = await this._execCm(['status', '--machinereadable', '--all']);
		if (result.exitCode !== 0) {
			throw new Error(`cm status failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}

		const lines = result.stdout.split(/\r?\n/).filter(l => l.length > 0);
		const changes: NormalizedChange[] = [];

		// Summary-only logging to avoid flooding output on large changesets
		log(`[cm status] ${lines.length} raw lines`);

		const scopedRoot = this._workspaceRoot();
		for (const line of lines) {
			if (line.startsWith('STATUS ')) continue;
			const parsed = parseStatusLine(line, scopedRoot);
			if (!parsed) {
				log(`[cm status] UNPARSED: "${line}"`);
				continue;
			}
			if (!showPrivate && parsed.changeType === 'private') continue;
			changes.push(parsed);
		}

		// F6 augmentation: when the caller asks for merge-touched files, fold
		// in any paths from the most recent merge record that cm omits from
		// status. Destination-bias auto-resolutions are the canonical case —
		// they mutate the workspace but don't show up in `cm status`.
		if (options?.includeRecentMerge && scopedRoot) {
			await this._augmentWithRecentMerge(scopedRoot, changes);
		}

		return { changes };
	}

	/**
	 * Read the persisted last-merge record and add synthetic NormalizedChange
	 * entries for merge-touched paths that aren't already in cm's status output.
	 * Existing entries get a `mergeOrigin` tag so callers can distinguish them.
	 */
	private async _augmentWithRecentMerge(
		workspaceRoot: string,
		changes: NormalizedChange[],
	): Promise<void> {
		const record = await readPendingMerge(workspaceRoot);
		if (!record) return;

		// Build a case-insensitive lookup of paths cm already reported. Plastic
		// emits absolute Windows paths in DO_* events but server-relative paths
		// in APPLY events and conflict records; we normalize to lowercase
		// forward-slash for comparison.
		const normalize = (p: string): string => p.toLowerCase().replace(/\\/g, '/');
		const existing = new Map<string, NormalizedChange>();
		for (const c of changes) {
			existing.set(normalize(c.path), c);
		}

		const tagAutoResolved = (mergePath: string): void => {
			const key = normalize(mergePath);
			// Try exact match first, then suffix match (mergedPaths may carry
			// absolute paths while cm status uses workspace-relative).
			let entry = existing.get(key);
			if (!entry) {
				for (const [k, v] of existing) {
					if (key.endsWith('/' + k) || k.endsWith('/' + key)) {
						entry = v;
						break;
					}
				}
			}
			if (entry) {
				entry.mergeOrigin = 'mergedAutoResolved';
			}
		};
		for (const c of record.autoResolved) tagAutoResolved(c.path);

		// Now add any mergedPaths cm omitted from status entirely.
		const reportedKeys = new Set(existing.keys());
		for (const mp of record.mergedPaths) {
			const key = normalize(mp);
			// Skip if cm already reports it (under any path form).
			let alreadyReported = reportedKeys.has(key);
			if (!alreadyReported) {
				for (const rk of reportedKeys) {
					if (key.endsWith('/' + rk) || rk.endsWith('/' + key)) {
						alreadyReported = true;
						break;
					}
				}
			}
			if (alreadyReported) continue;

			// Strip absolute-path prefix if present so the synthetic entry uses
			// the same path form as the rest of the status output. We don't have
			// the exact workspace-relative form cm would use, so fall back to
			// the path verbatim when stripping isn't possible.
			let displayPath = mp;
			const wsNorm = workspaceRoot.toLowerCase().replace(/\\/g, '/');
			const mpNorm = mp.toLowerCase().replace(/\\/g, '/');
			if (mpNorm.startsWith(wsNorm + '/') || mpNorm.startsWith(wsNorm + '\\')) {
				displayPath = mp.substring(workspaceRoot.length + 1);
			} else if (mp.startsWith('/')) {
				// Server-relative — drop the leading slash for display consistency.
				displayPath = mp.replace(/^\/+/, '');
			}

			changes.push({
				path: displayPath,
				changeType: 'changed',  // best-effort; the real type is invisible to us
				dataType: 'File',
				mergeOrigin: 'mergedClean',
			});
		}
	}

	async getCurrentBranch(): Promise<string | undefined> {
		// Primary: read from .plastic/plastic.selector (always up to date)
		const wsRoot = this._workspaceRoot();
		if (wsRoot && hasPlasticWorkspace(wsRoot)) {
			const info = detectWorkspace(wsRoot);
			if (info?.currentBranch) {
				return info.currentBranch;
			}
		}

		// Fallback: cm find changeset with the current changeset id
		try {
			const wiResult = await this._execCm(['wi', '--machinereadable']);
			if (wiResult.exitCode === 0) {
				// Output: "CS <id> ..." — extract changeset id and query its branch
				const csMatch = wiResult.stdout.match(/^CS\s+(\d+)/);
				if (csMatch) {
					const csId = csMatch[1];
					const brResult = await this._execCm([
						'find', 'changeset',
						`where changesetid=${csId}`,
						'--format={branch}',
						'--nototal',
					]);
					if (brResult.exitCode === 0) {
						const branch = brResult.stdout.trim().split(/\r?\n/)[0]?.trim();
						if (branch) {
							log(`[getCurrentBranch] resolved from cs ${csId}: ${branch}`);
							return branch;
						}
					}
				}
			}
		} catch {
			// Non-critical
		}

		log('[getCurrentBranch] Could not determine current branch');
		return undefined;
	}

	/**
	 * Resolve the workspace's current changeset id (HEAD). Returns undefined
	 * when `cm wi` doesn't expose one — e.g. fresh workspace, transient cm
	 * failure. B3 (0.5.3) — created so `bpscm.createLabel` can default the
	 * "leave empty for latest" path to a real cs:N instead of cs:0.
	 */
	async getCurrentChangesetId(): Promise<number | undefined> {
		try {
			const wiResult = await this._execCm(['wi', '--machinereadable']);
			if (wiResult.exitCode !== 0) return undefined;
			const m = wiResult.stdout.match(/^CS\s+(\d+)/);
			if (!m) return undefined;
			const id = parseInt(m[1], 10);
			return Number.isFinite(id) && id > 0 ? id : undefined;
		} catch (err) {
			log(`[getCurrentChangesetId] failed: ${err instanceof Error ? err.message : String(err)}`);
			return undefined;
		}
	}

	async checkin(paths: string[], comment: string): Promise<CheckinResult> {
		const args = ['checkin', `-c=${comment}`, '--machinereadable', ...paths];
		const result = await this._execCm(args);

		if (result.exitCode !== 0) {
			// Include both stderr and stdout so the retry regex in _checkinWithRetry
			// can match "not changed" errors regardless of which stream cm uses.
			const detail = [result.stderr, result.stdout].filter(Boolean).join('\n');
			throw new Error(`cm checkin failed (exit ${result.exitCode}): ${detail}`);
		}

		const csMatch = result.stdout.match(/cs:(\d+)/);
		// Greedy match up to end-of-line so branch names containing spaces
		// (e.g. "/main/development/task 897 - RMB stops working") parse cleanly.
		const branchMatch = result.stdout.match(/(?:^|\s)br:(.+?)\s*$/m)
			|| result.stdout.match(/branch\s+"?([^"\n]+)/);

		if (!csMatch) {
			throw new Error(`cm checkin succeeded but could not parse changeset ID from: ${result.stdout}`);
		}

		log(`Checked in ${paths.length} file(s): "${comment}"`);

		// When cm's machine-readable checkin output omits the branch (the
		// default in modern cm versions), fall back to getCurrentBranch which
		// resolves via cm wi → cm find changeset. Pre-fix this returned the
		// string "unknown" and showed up in the output channel as
		// "Checkin result: changeset N on branch unknown" — confusing.
		let branchName = branchMatch?.[1]?.trim();
		if (!branchName) {
			branchName = (await this.getCurrentBranch().catch(() => undefined)) ?? 'unknown';
		}

		return {
			changesetId: parseInt(csMatch[1], 10),
			branchName,
		};
	}

	async getFileContent(revSpec: string): Promise<Uint8Array | undefined> {
		log(`[getFileContent] revSpec=${revSpec}`);

		// 1) serverpath:/path#cs:N — history graph and changeset diff views.
		const csMatch = revSpec.match(/^serverpath:(.+)#cs:(\d+)$/);
		if (csMatch) {
			const serverPath = csMatch[1];
			const csId = csMatch[2];
			return this.catAtChangeset(serverPath, csId);
		}

		// 2) Bare serverpath:/path — SCM panel diff (quick-diff base side).
		// cm cat <path> with no revspec returns the working copy on most
		// Plastic versions — which would make the diff show identical sides.
		// Resolve workspace HEAD and cat at THAT changeset so we get the
		// loaded base revision, not the current edits.
		const bareServerPath = revSpec.match(/^serverpath:\/(.+)$/);
		if (bareServerPath) {
			const relativePath = bareServerPath[1];
			const head = await this.getCurrentChangesetId();
			if (head !== undefined) {
				log(`[getFileContent] bare serverpath → resolving HEAD cs:${head} for ${relativePath}`);
				const fromHead = await this.catAtChangeset('/' + relativePath, String(head));
				if (fromHead && fromHead.length > 0) return fromHead;
				log(`[getFileContent] HEAD-based fetch returned empty, falling back to bare cm cat`);
			}
			// Last-resort fallback — bare path. Works for files whose base
			// is identical to the working copy (no local edits) but produces
			// an empty diff for files with local changes.
			return this.catRevision(relativePath, relativePath);
		}

		// 3) Direct revspec (e.g. revid:N, br:..., from quick diff fallback)
		return this.catRevision(revSpec, revSpec);
	}

	/**
	 * Fetch a file's bytes at a specific changeset, trying multiple cm forms
	 * in priority order. Plastic's "stable" path is `revid:N` resolved via
	 * `cm find revision` — but that query is sensitive to the exact item-path
	 * format the repo uses, and silently returns no rows when off. The
	 * direct `cm cat serverpath:/path#cs:N` form works on some cm versions
	 * but not all. Trying them in order gives us the best of both.
	 *
	 * Returns the byte content or undefined when every strategy failed.
	 */
	private async catAtChangeset(serverPath: string, csId: string): Promise<Uint8Array | undefined> {
		// Strategy 1 — resolve revid via cm find revision, cat revid:N. Most
		// portable when the path-match succeeds; rejects with empty stdout
		// when it doesn't.
		const revId = await this.resolveRevisionId(serverPath, csId);
		if (revId) {
			log(`[catAtChangeset] revid:${revId} (cs=${csId}, path=${serverPath})`);
			const bytes = await this.catRevision(`revid:${revId}`, serverPath);
			if (bytes && bytes.length > 0) return bytes;
		}

		// Strategy 2 — direct revspec. cm cat accepts
		// `serverpath:/path#cs:N`; the leading-slash form is what the
		// graph view sends us. Try both with and without to survive
		// canonicalisation drift between Plastic versions.
		const normalized = serverPath.startsWith('/') ? serverPath : '/' + serverPath;
		const revSpecs = [
			`serverpath:${normalized}#cs:${csId}`,
			`serverpath:${normalized.substring(1)}#cs:${csId}`,
		];
		for (const rs of revSpecs) {
			log(`[catAtChangeset] direct revspec: ${rs}`);
			const bytes = await this.catRevision(rs, serverPath);
			if (bytes && bytes.length > 0) return bytes;
		}

		log(`[catAtChangeset] all strategies failed for cs=${csId} path=${serverPath}`);
		return undefined;
	}

	/**
	 * Fetch revision content via `cm cat <revSpec> --file=<temp>`.
	 *
	 * Asks cm to write the file bytes directly to a temp path via its own
	 * file I/O — bypassing stdout entirely. Then reads the temp back as a
	 * Buffer. This is byte-accurate for any encoding (UTF-8 with CJK,
	 * Shift-JIS, GBK, raw binary, …).
	 *
	 * Why this matters (GitHub issue #1 — https://github.com/Lint111/BetterPSCM/issues/1):
	 * the previous `cm cat --raw` path captured cm's STDOUT, which on
	 * Windows gets re-encoded through the active console code page. cm
	 * substitutes `?` for any character that doesn't fit the code page, so
	 * Japanese / Chinese / Korean text arrived as a sea of question marks
	 * even when the file on disk was perfectly valid UTF-8. The earlier
	 * `Buffer.from(stdout, 'binary')` step then truncated whatever survived
	 * to latin1. Two failure modes stacked.
	 *
	 * `cm cat --file=<path>` skips both: cm writes raw bytes to the file
	 * via its own FileStream and never touches stdout encoding.
	 *
	 * Cost: ~1–2 ms per call (temp file write + read). Negligible compared
	 * to the cm spawn itself; eliminates a whole class of encoding bugs.
	 */
	private async catRevision(catArg: string, _pathHint: string): Promise<Uint8Array | undefined> {
		// Try the OS tmpdir first (fast, doesn't pollute the workspace),
		// and fall back to a workspace-relative path when that fails. The
		// workspace-relative fallback covers the WSL-driven integration test
		// case where Node sees `/tmp/...` but cm.exe (Windows binary) can't
		// resolve that path. Both strategies use `cm cat --file=<path>` which
		// writes bytes via cm's own File I/O — bypassing the broken stdout
		// encoding pipeline that destroyed multi-byte UTF-8 in 0.5.0
		// (GitHub issue #1).
		const tempLeaf = `cat-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
		const wsRoot = this._workspaceRoot();

		const strategies: Array<{ cmArg: string; readPath: string; setup?: () => Promise<void> }> = [
			// Strategy 1: OS tmpdir. Fast, no workspace pollution.
			{
				cmArg: `--file=${join(tmpdir(), 'bpscm-' + tempLeaf)}`,
				readPath: join(tmpdir(), 'bpscm-' + tempLeaf),
			},
		];
		if (wsRoot) {
			// Strategy 2: workspace-relative inside .plastic/bpscm/. cm.exe
			// always resolves the relative path against its own cwd (the
			// workspace root), so it works whether cm is native Windows or
			// driven cross-platform from WSL.
			strategies.push({
				cmArg: `--file=.plastic/bpscm/${tempLeaf}`,
				readPath: join(wsRoot, '.plastic', 'bpscm', tempLeaf),
				setup: async () => { await mkdir(join(wsRoot, '.plastic', 'bpscm'), { recursive: true }); },
			});
		}

		let lastErr: unknown;
		for (const strat of strategies) {
			try {
				if (strat.setup) await strat.setup();
				const result = await this._execCm(['cat', catArg, strat.cmArg], undefined, { skipGuard: true });
				if (result.exitCode !== 0) {
					log(`[catRevision] strategy "${strat.cmArg}" exited ${result.exitCode}: ${result.stderr || result.stdout}`);
					continue;
				}
				const bytes = await readFile(strat.readPath);
				unlink(strat.readPath).catch(() => {});
				return bytes;
			} catch (err) {
				lastErr = err;
				log(`[catRevision] strategy "${strat.cmArg}" threw: ${err instanceof Error ? err.message : String(err)}`);
				unlink(strat.readPath).catch(() => {});
			}
		}
		log(`[catRevision] all strategies failed for ${catArg}${lastErr ? ` (last error: ${lastErr})` : ''}`);
		return undefined;
	}

	/**
	 * Resolve a file path + changeset ID to a concrete revision ID.
	 * First tries exact match (file modified in this changeset), then
	 * falls back to finding the latest revision at or before this changeset.
	 */
	private async resolveRevisionId(serverPath: string, csId: string): Promise<string | undefined> {
		const escapedPath = serverPath.replace(/'/g, "''");
		// cm's `item` field stores file paths in a canonical form that varies
		// across Plastic versions and repo configs — sometimes with the
		// leading slash, sometimes without. We try both variants so a single
		// query format mismatch doesn't silently break the whole diff view.
		// Variants are ordered by likelihood (no-leading-slash first because
		// that was the "known working" form per prior CLAUDE.md notes).
		const stripped = escapedPath.startsWith('/') ? escapedPath.substring(1) : escapedPath;
		const withSlash = escapedPath.startsWith('/') ? escapedPath : '/' + escapedPath;
		const itemVariants = stripped === withSlash ? [stripped] : [stripped, withSlash];

		for (const itemPath of itemVariants) {
			// 1. Exact match: file was modified in this changeset.
			const exact = await this.queryRevisionId(
				`where changeset=${csId} and item='${itemPath}'`,
			);
			if (exact) {
				log(`[resolveRevisionId] exact match cs=${csId} item='${itemPath}' → revid:${exact}`);
				return exact;
			}

			// 2. Latest revision of this file at or before this changeset.
			const latest = await this.queryRevisionId(
				`where changeset<=${csId} and item='${itemPath}' order by changeset desc limit 1`,
			);
			if (latest) {
				log(`[resolveRevisionId] latest<=cs:${csId} item='${itemPath}' → revid:${latest}`);
				return latest;
			}
		}

		// 3. Suffix fallback — match by file name only with `item like '%/<basename>'`.
		// Less precise but rescues cases where the stored `item` includes a
		// repo-side prefix we don't know about (e.g. `code/main/Foo.cs` while
		// the workspace sees `Foo.cs`). Only used after exact-match variants
		// failed so we don't accidentally pick a different file with the
		// same name when an exact match exists.
		const basename = serverPath.split('/').pop()?.replace(/'/g, "''");
		if (basename && basename.length > 0) {
			const fuzzy = await this.queryRevisionId(
				`where changeset<=${csId} and item like '%/${basename}' order by changeset desc limit 1`,
			);
			if (fuzzy) {
				log(`[resolveRevisionId] fuzzy suffix cs<=${csId} basename='${basename}' → revid:${fuzzy}`);
				return fuzzy;
			}
		}

		log(`[resolveRevisionId] all attempts failed for cs=${csId} path=${serverPath}`);
		return undefined;
	}

	/**
	 * Run cm find revision with the given where clause, trying multiple format fields.
	 */
	private async queryRevisionId(whereClause: string): Promise<string | undefined> {
		for (const fmt of ['{id}', '{revisionid}', '{revid}']) {
			const result = await this._execCm([
				'find', 'revision', whereClause, `--format=${fmt}`, '--nototal',
			]);
			if (result.exitCode === 0) {
				const revId = result.stdout.trim().split(/\r?\n/)[0]?.trim();
				if (revId && /^\d+$/.test(revId)) return revId;
			}
			const errMsg = (result.stderr || result.stdout).trim();
			// If format field is not valid, try next; if query field is not valid, abort
			if (errMsg.includes('not valid for the specified object type')) continue;
			if (errMsg.includes('not valid on performed query')) break;
		}
		return undefined;
	}

	async listBranches(options?: {
		currentOnly?: boolean;
		pattern?: string;
		owner?: string;
		since?: string;
	}): Promise<BranchInfo[]> {
		// F8: optional server-side filters reduce token noise on large repos.
		// `owner` and `since` go through `cm find branch where ...` so they
		// don't ship gigabytes of branch metadata across the wire. `pattern`
		// is applied client-side because cm's `name like` syntax has version
		// drift across Plastic releases. `currentOnly` short-circuits to the
		// branch-detection path so we don't list anything else.
		if (options?.currentOnly) {
			const current = await this.getCurrentBranch();
			if (!current) return [];
			const all = await this._listBranchesRaw();
			return all.filter((b) => b.name === current);
		}

		const whereClauses: string[] = [];
		if (options?.owner) {
			const escapedOwner = options.owner.replace(/'/g, "''");
			whereClauses.push(`owner = '${escapedOwner}'`);
		}
		if (options?.since) {
			// cm `date > 'yyyy-MM-dd'` is supported by `cm find branch where ...`.
			const escapedSince = options.since.replace(/'/g, "''");
			whereClauses.push(`date >= '${escapedSince}'`);
		}

		const all = await this._listBranchesRaw(whereClauses.length > 0 ? `where ${whereClauses.join(' and ')}` : undefined);
		if (!options?.pattern) return all;
		const needle = options.pattern.toLowerCase();
		return all.filter((b) => b.name.toLowerCase().includes(needle));
	}

	private async _listBranchesRaw(whereClause?: string): Promise<BranchInfo[]> {
		const args: string[] = ['find', 'branch'];
		if (whereClause) args.push(whereClause);
		args.push(
			'--format={name}#{id}#{owner}#{date}#{comment}',
			'--dateformat=yyyy-MM-ddTHH:mm:ssK',
			'--nototal',
		);
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm find branch failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		const lines = result.stdout.split(/\r?\n/).filter(l => l.length > 0);
		return lines.map(parseBranchLine).filter((b): b is BranchInfo => b !== undefined);
	}

	async createBranch(name: string, comment?: string): Promise<BranchInfo> {
		const args = ['branch', 'create', name];
		if (comment) {
			args.push(`-c=${comment}`);
		}
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm branch create failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}

		log(`Created branch "${name}"`);
		return {
			id: 0,
			name,
			owner: '',
			date: '',
			comment: comment ?? undefined,
			isMain: false,
		};
	}

	async deleteBranch(branchId: number): Promise<void> {
		const result = await this._execCm(['branch', 'delete', String(branchId)]);
		if (result.exitCode !== 0) {
			throw new Error(`cm branch delete failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		log(`Deleted branch ${branchId}`);
	}

	async switchBranch(branchName: string): Promise<void> {
		const startedAt = Date.now();
		log(`[switchBranch] starting cm switch br:${branchName}`);
		const result = await this._execCm(['switch', `br:${branchName}`]);
		const elapsed = Date.now() - startedAt;
		if (result.exitCode !== 0) {
			log(`[switchBranch] cm switch failed after ${elapsed}ms (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
			throw new Error(`cm switch failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		log(`[switchBranch] switched to "${branchName}" in ${elapsed}ms`);
	}

	async listChangesets(branchName?: string, limit?: number): Promise<ChangesetInfo[]> {
		const query = buildChangesetQuery(branchName, limit);
		const args = [
			'find', 'changeset',
			query,
			// Record-start marker so multi-line/#-bearing comments can't corrupt parsing.
			// {comment} MUST be the last field — it may contain '#' and newlines.
			'--format=@@CS@@{changesetid}#{branch}#{owner}#{date}#{parent}#{comment}',
			// Force ISO-8601 dates. Without this, cm uses the OS locale format
			// (e.g. dd/MM/yyyy on non-US systems), which JS `new Date()` then
			// mis-parses as MM/dd — producing future dates and negative "Nd ago".
			'--dateformat=yyyy-MM-ddTHH:mm:ssK',
			'--nototal',
		];
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			// If {parent} field is unsupported, fall back without it
			if (result.stderr?.includes('parent') || result.stdout?.includes('parent')) {
				return this.listChangesetsWithoutParent(branchName, limit);
			}
			throw new Error(`cm find changeset failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}

		const records = result.stdout.split('@@CS@@').slice(1);
		return records.map(parseChangesetRecord).filter((c): c is ChangesetInfo => c !== undefined);
	}

	async listChangesetsOnBranch(
		branch: string,
		options?: { since?: number; until?: number; limit?: number },
	): Promise<ChangesetInfo[]> {
		// F12: dedicated range query so callers don't have to write `cm find changeset where ...`
		// by hand. We use the same record-shape + ISO date format as listChangesets.
		//
		// F15 fix (0.5.2): `cm find` does NOT support a `--limit` flag — the 0.5.0
		// implementation passed it and got `Unexpected option --limit` back. We
		// fetch the full result and slice client-side. Cheap for the common case
		// (branch-scoped + range-bounded queries return ≤ a few hundred rows);
		// for repos where this matters we'd add a server-side limit clause to
		// the `where` query if Plastic ever supports `LIMIT` in there.
		const escapedBranch = branch.replace(/'/g, "''");
		const clauses: string[] = [`branch='${escapedBranch}'`];
		if (options?.since !== undefined) clauses.push(`changesetid >= ${options.since}`);
		if (options?.until !== undefined) clauses.push(`changesetid <= ${options.until}`);
		const where = `where ${clauses.join(' and ')} order by changesetid desc`;
		const args = [
			'find', 'changeset',
			where,
			'--format=@@CS@@{changesetid}#{branch}#{owner}#{date}#{parent}#{comment}',
			'--dateformat=yyyy-MM-ddTHH:mm:ssK',
			'--nototal',
		];
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm find changeset failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		const records = result.stdout.split('@@CS@@').slice(1);
		const all = records.map(parseChangesetRecord).filter((c): c is ChangesetInfo => c !== undefined);
		if (options?.limit !== undefined && options.limit > 0 && all.length > options.limit) {
			return all.slice(0, options.limit);
		}
		return all;
	}

	async listMerges(): Promise<MergeLink[]> {
		// `cm find merge` returns one row per merge link with the src/dst changeset
		// IDs (user-facing numbers, same scale as {changesetid}).
		const result = await this._execCm([
			'find', 'merge',
			'--format={srcchangeset}#{dstchangeset}',
			'--nototal',
		]);
		if (result.exitCode !== 0) {
			throw new Error(`cm find merge failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		const lines = result.stdout.split(/\r?\n/).filter(l => l.length > 0);
		const out: MergeLink[] = [];
		for (const line of lines) {
			const parts = line.split('#');
			if (parts.length < 2) continue;
			const src = parseInt(parts[0], 10);
			const dst = parseInt(parts[1], 10);
			if (Number.isFinite(src) && Number.isFinite(dst)) out.push({ src, dst });
		}
		return out;
	}

	private async listChangesetsWithoutParent(branchName?: string, limit?: number): Promise<ChangesetInfo[]> {
		const query = buildChangesetQuery(branchName, limit);
		const args = [
			'find', 'changeset',
			query,
			// Record-start marker so multi-line/#-bearing comments can't corrupt parsing.
			// {comment} MUST be the last field — it may contain '#' and newlines.
			'--format=@@CS@@{changesetid}#{branch}#{owner}#{date}#{comment}',
			'--dateformat=yyyy-MM-ddTHH:mm:ssK',
			'--nototal',
		];
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm find changeset failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}

		const records = result.stdout.split('@@CS@@').slice(1);
		return records.map(parseChangesetRecordNoParent).filter((c): c is ChangesetInfo => c !== undefined);
	}

	async updateWorkspace(
		onProgress?: (path: string, processed: number) => void,
	): Promise<UpdateResult> {
		// Y3 (0.5.3): when a progress callback is supplied, stream the cm
		// output so the UI can show per-file progress in real time. When
		// not supplied, fall back to the buffered exec path — slightly
		// faster and avoids the spawn-pipe machinery when no caller cares.
		const args = ['update', '--machinereadable'];
		let result: { stdout: string; stderr: string; exitCode: number };
		if (onProgress) {
			let processed = 0;
			result = await this._execCmStreaming(args, (line) => {
				const path = parseUpdateProgressLine(line);
				if (path) {
					processed++;
					onProgress(path, processed);
				}
			});
		} else {
			result = await this._execCm(args);
		}
		if (result.exitCode !== 0) {
			const output = result.stderr || result.stdout;
			// Check for conflicts
			if (output.includes('conflict') || output.includes('CONFLICT')) {
				const conflicts = output.split(/\r?\n/)
					.filter(l => l.toLowerCase().includes('conflict'))
					.map(l => l.trim());
				return { updatedFiles: 0, conflicts };
			}
			throw new Error(`cm update failed (exit ${result.exitCode}): ${output}`);
		}

		// Count updated files from output
		const lines = result.stdout.split(/\r?\n/).filter(l => l.trim().length > 0);
		const conflicts: string[] = [];
		let updatedFiles = 0;
		for (const line of lines) {
			if (line.toLowerCase().includes('conflict')) {
				conflicts.push(line.trim());
			} else if (!line.startsWith('STATUS ') && !line.startsWith('Total ')) {
				updatedFiles++;
			}
		}

		log(`Workspace updated: ${updatedFiles} files, ${conflicts.length} conflicts`);
		return { updatedFiles, conflicts };
	}

	async getChangesetDiff(changesetId: number, parentId: number): Promise<ChangesetDiffItem[]> {
		log(`[getChangesetDiff] cs=${changesetId}, parent=${parentId}`);

		// `cm diff cs:A cs:B` with `--format={path}|{status}` returns one line
		// per affected file in a stable, parser-friendly shape.
		//
		// History (the bug T6 surfaced): an earlier revision of this method
		// passed `--machinereadable` here, copied from the `cm status` path.
		// cm.exe doesn't accept that flag on the `diff` verb — every call
		// failed with "Unexpected option --machinereadable" and fell through
		// to the slow `cm find revision` fallback. With T3 prewarming the
		// top-10 visible changesets after every history-graph render, that
		// bug was costing ~15-20s of cm CPU per render. Switching to
		// `--format=...` is the documented headless form (matches what
		// `cmGuard.guardDiff` would inject anyway for single-revspec form).
		const FORMAT_FLAG = '--format={path}|{status}';

		const result = await this._execCm([
			'diff', `cs:${parentId}`, `cs:${changesetId}`, FORMAT_FLAG,
		]);

		if (result.exitCode === 0 && result.stdout.trim().length > 0) {
			log(`[getChangesetDiff] cm diff succeeded, raw output (first 500): ${result.stdout.substring(0, 500)}`);
			const items = parseDiffOutput(result.stdout);
			if (items.length > 0) {
				log(`[getChangesetDiff] parsed ${items.length} items from cm diff`);
				await this.tagDirectories(changesetId, items);
				return items;
			}
			log(`[getChangesetDiff] cm diff output parsed to 0 items, trying fallbacks`);
		} else {
			log(`[getChangesetDiff] cm diff failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}

		// Fallback 1: same call shape with `--repositorypaths` to coerce
		// repository-style paths on workspaces where the default emits
		// workspace-relative paths the parser can't keep aligned.
		const result2 = await this._execCm([
			'diff', `cs:${parentId}`, `cs:${changesetId}`, FORMAT_FLAG, '--repositorypaths',
		]);
		if (result2.exitCode === 0 && result2.stdout.trim().length > 0) {
			log(`[getChangesetDiff] cm diff (alt flags) raw output (first 500): ${result2.stdout.substring(0, 500)}`);
			const items = parseDiffOutput(result2.stdout);
			if (items.length > 0) {
				log(`[getChangesetDiff] parsed ${items.length} items from cm diff (alt flags)`);
				await this.tagDirectories(changesetId, items);
				return items;
			}
		}

		// Fallback 2: try cm find revision for the changeset
		log(`[getChangesetDiff] trying cm find revision fallback`);
		return this.getChangesetRevisions(changesetId);
	}

	/**
	 * Enrich diff items with isDirectory flags by cross-referencing
	 * `cm find revision` (which reports the revision type: dir/txt/bin).
	 * Used so the UI can render folder icons and skip click-to-diff on folders.
	 */
	private async tagDirectories(changesetId: number, items: ChangesetDiffItem[]): Promise<void> {
		try {
			const result = await this._execCm([
				'find', 'revision',
				`where changeset=${changesetId}`,
				'--format={path}#{type}',
				'--nototal',
			]);
			if (result.exitCode !== 0) return;
			const dirPaths = new Set<string>();
			for (const line of result.stdout.split(/\r?\n/)) {
				const parts = line.split('#');
				if (parts.length < 2) continue;
				const typeStr = parts[1].trim().toLowerCase();
				if (typeStr === 'dir' || typeStr.includes('directory')) {
					dirPaths.add(normalizePath(parts[0].trim()));
				}
			}
			if (dirPaths.size === 0) return;
			for (const item of items) {
				const p = normalizePath(item.path);
				if (dirPaths.has(p) || dirPaths.has('/' + p) || dirPaths.has(p.replace(/^\//, ''))) {
					item.isDirectory = true;
				}
			}
		} catch (err) {
			log(`[tagDirectories] failed: ${err instanceof Error ? err.message : err}`);
		}
	}

	/**
	 * Find all changesets that touched the given path(s), returning full
	 * ChangesetInfo entries (not just IDs).
	 *
	 * Uses `cm find revision where item='item:<relPath>'` — a single query
	 * that returns both the changeset data and the full set of revisions,
	 * across every branch in the repo. Previous attempts went through
	 * `cm history` → `cm find changeset where changesetid=N`, but the
	 * latter returns nothing for some IDs that `cm history` surfaces (likely
	 * changesets on attic/merged-away branches), silently dropping matches.
	 *
	 * Paths may be absolute workspace paths or already-workspace-relative;
	 * they're converted to `item:<forward/slash/rel>` objectspecs here.
	 */
	async findChangesetsTouchingPath(pathOrPaths: string | string[]): Promise<ChangesetInfo[]> {
		const raw = (Array.isArray(pathOrPaths) ? pathOrPaths : [pathOrPaths])
			.map(p => p.trim())
			.filter(p => p.length > 0);
		if (raw.length === 0) return [];

		const wsRoot = this._workspaceRoot();
		const relPaths = raw.map(p => this.toWorkspaceRelativeObjectspec(p, wsRoot)).filter((p): p is string => !!p);
		if (relPaths.length === 0) {
			log(`[findChangesetsTouchingPath] no paths could be resolved relative to workspace root`);
			return [];
		}

		// Escape single quotes in paths for the cm query literal.
		const orClause = relPaths
			.map(rel => `item='item:${rel.replace(/'/g, "''")}'`)
			.join(' or ');
		const where = `where (${orClause})`;

		const args = [
			'find', 'revision',
			where,
			// Record-start marker so multi-line/#-bearing comments can't corrupt parsing.
			'--format=@@CS@@{changeset}#{branch}#{owner}#{date}#{parent}#{comment}',
			'--dateformat=yyyy-MM-ddTHH:mm:ssK',
			'--nototal',
		];
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			log(`[findChangesetsTouchingPath] cm find revision failed (exit ${result.exitCode}): ${result.stderr.substring(0, 300)}`);
			return [];
		}

		// Dedupe by changeset id — revision query returns one row per file,
		// and the same changeset may have touched multiple matching paths.
		const byId = new Map<number, ChangesetInfo>();
		const records = result.stdout.split('@@CS@@').slice(1);
		for (const rec of records) {
			const cs = parseChangesetRecord(rec);
			if (cs && !byId.has(cs.id)) byId.set(cs.id, cs);
		}
		return Array.from(byId.values()).sort((a, b) => b.id - a.id);
	}

	/**
	 * Convert an absolute or workspace-relative path into the forward-slash
	 * relative form used by Plastic `item:` objectspecs. Returns undefined
	 * if the path can't be resolved (e.g. outside the workspace).
	 */
	private toWorkspaceRelativeObjectspec(path: string, wsRoot?: string): string | undefined {
		let rel = path.replace(/\\/g, '/');
		if (wsRoot) {
			const rootNorm = wsRoot.replace(/\\/g, '/').replace(/\/$/, '');
			// Case-insensitive prefix strip (Windows paths).
			if (rel.toLowerCase().startsWith(rootNorm.toLowerCase() + '/')) {
				rel = rel.substring(rootNorm.length + 1);
			} else if (rel.toLowerCase() === rootNorm.toLowerCase()) {
				rel = '';
			}
		}
		// Strip any remaining drive letter / leading slash.
		rel = rel.replace(/^[a-zA-Z]:\//, '').replace(/^\/+/, '');
		if (rel.length === 0) return undefined;
		return rel;
	}

	private async getChangesetRevisions(changesetId: number): Promise<ChangesetDiffItem[]> {
		const result = await this._execCm([
			'find', 'revision',
			`where changeset=${changesetId}`,
			'--format={path}#{type}',
			'--nototal',
		]);
		if (result.exitCode !== 0) {
			log(`[getChangesetRevisions] cm find revision failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
			return [];
		}
		log(`[getChangesetRevisions] raw output (first 500): ${result.stdout.substring(0, 500)}`);
		const lines = result.stdout.split(/\r?\n/).filter(l => l.length > 0);
		const items = lines.map(parseRevisionLine).filter((r): r is ChangesetDiffItem => r !== undefined);
		log(`[getChangesetRevisions] parsed ${items.length} items`);
		return items;
	}

	// Phase 4 — Code reviews
	async listCodeReviews(filter?: 'all' | 'assignedToMe' | 'createdByMe' | 'pending'): Promise<CodeReviewInfo[]> {
		const whereClause = filter === 'assignedToMe' ? "where assignee = 'me'"
			: filter === 'createdByMe' ? "where owner = 'me'"
			: filter === 'pending' ? "where status = 'Under review'"
			: undefined;
		const args = [
			'find', 'review',
			...(whereClause ? [whereClause] : []),
			'--format={id}#{title}#{status}#{owner}#{date}#{targettype}#{target}#{assignee}',
			'--dateformat=yyyy-MM-ddTHH:mm:ssK',
			'--nototal',
		];
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm find review failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		const lines = result.stdout.split(/\r?\n/).filter(l => l.length > 0);
		return lines.map(parseReviewLine).filter((r): r is CodeReviewInfo => r !== undefined);
	}
	async getCodeReview(id: number): Promise<CodeReviewInfo> {
		const result = await this._execCm([
			'find', 'review',
			`where id=${id}`,
			'--format={id}#{title}#{status}#{owner}#{date}#{targettype}#{target}#{assignee}',
			'--dateformat=yyyy-MM-ddTHH:mm:ssK',
			'--nototal',
		]);
		if (result.exitCode !== 0) {
			throw new Error(`cm find review failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		const lines = result.stdout.split(/\r?\n/).filter(l => l.length > 0);
		const reviews = lines.map(parseReviewLine).filter((r): r is CodeReviewInfo => r !== undefined);
		if (reviews.length === 0) {
			throw new Error(`Code review ${id} not found`);
		}
		return reviews[0];
	}
	async createCodeReview(params: CreateReviewParams): Promise<CodeReviewInfo> {
		let spec: string;
		if (params.targetSpec) {
			spec = params.targetType === 'Branch'
				? `br:${params.targetSpec}`
				: `cs:${params.targetSpec}`;
		} else {
			spec = params.targetType === 'Branch'
				? `br:id:${params.targetId}`
				: `cs:${params.targetId}`;
		}

		const args = ['codereview', spec, params.title, '--format={id}'];
		if (params.reviewers && params.reviewers.length > 0) {
			args.push(`--assignee=${params.reviewers[0]}`);
		}

		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm codereview create failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}

		const newId = parseInt(result.stdout.trim(), 10);
		if (isNaN(newId)) {
			throw new Error(`cm codereview returned unexpected output: ${result.stdout}`);
		}

		return this.getCodeReview(newId);
	}
	async deleteCodeReview(id: number): Promise<void> {
		const result = await this._execCm(['codereview', '-d', String(id)]);
		if (result.exitCode !== 0) {
			throw new Error(`cm codereview delete failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
	}

	async updateCodeReviewStatus(id: number, status: ReviewStatus): Promise<void> {
		const result = await this._execCm(['codereview', '-e', String(id), `--status=${status}`]);
		if (result.exitCode !== 0) {
			throw new Error(`cm codereview edit failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
	}
	async getReviewComments(): Promise<ReviewCommentInfo[]> { throw new NotSupportedError('getReviewComments', 'cm CLI'); }
	async addReviewComment(): Promise<ReviewCommentInfo> { throw new NotSupportedError('addReviewComment', 'cm CLI'); }
	async getReviewers(): Promise<ReviewerInfo[]> { throw new NotSupportedError('getReviewers', 'cm CLI'); }
	async addReviewers(): Promise<void> { throw new NotSupportedError('addReviewers', 'cm CLI (requires REST API backend for managing reviewers)'); }
	async removeReviewer(): Promise<void> { throw new NotSupportedError('removeReviewer', 'cm CLI (requires REST API backend for managing reviewers)'); }
	async updateReviewerStatus(): Promise<void> { throw new NotSupportedError('updateReviewerStatus', 'cm CLI (requires REST API backend for managing reviewers)'); }

	// Phase 4b — review comment resolution
	async resolveRevisionPaths(revisionIds: number[]): Promise<Map<number, string>> {
		if (revisionIds.length === 0) return new Map();

		const CHUNK_SIZE = 50;
		const pathMap = new Map<number, string>();

		for (let i = 0; i < revisionIds.length; i += CHUNK_SIZE) {
			const chunk = revisionIds.slice(i, i + CHUNK_SIZE);
			const whereClause = chunk.map(id => `id=${id}`).join(' or ');
			const result = await this._execCm([
				'find', 'revision',
				`where ${whereClause}`,
				'--format={item}#{id}',
				'--nototal',
			]);
			if (result.exitCode !== 0) {
				throw new Error(`cm find revision failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
			}
			for (const line of result.stdout.split(/\r?\n/).filter(l => l.length > 0)) {
				const sepIdx = line.lastIndexOf('#');
				if (sepIdx < 0) continue;
				const filePath = line.substring(0, sepIdx);
				const id = parseInt(line.substring(sepIdx + 1), 10);
				if (!isNaN(id)) pathMap.set(id, filePath);
			}
		}

		return pathMap;
	}

	// Phase 5 — Labels
	async listLabels(): Promise<LabelInfo[]> {
		const result = await this._execCm([
			'find', 'label',
			'--format={name}#{id}#{owner}#{date}#{changeset}#{comment}',
			'--dateformat=yyyy-MM-ddTHH:mm:ssK',
			'--nototal',
		]);
		if (result.exitCode !== 0) {
			throw new Error(`cm find label failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		const lines = result.stdout.split(/\r?\n/).filter(l => l.length > 0);
		return lines.map(parseLabelLine).filter((l): l is LabelInfo => l !== undefined);
	}

	async createLabel(params: CreateLabelParams): Promise<LabelInfo> {
		const args = ['label', params.name, `cs:${params.changesetId}`];
		if (params.comment) args.push(`-c=${params.comment}`);
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm label failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		return {
			id: 0, // cm doesn't return label ID
			name: params.name,
			owner: '',
			date: new Date().toISOString(),
			changesetId: params.changesetId,
			comment: params.comment,
		};
	}

	async deleteLabel(id: number): Promise<void> {
		// cm doesn't delete by ID, need to find name first
		const result = await this._execCm([
			'find', 'label', `where id=${id}`, '--format={name}', '--nototal',
		]);
		if (result.exitCode !== 0 || !result.stdout.trim()) {
			throw new Error(`Label with ID ${id} not found`);
		}
		const name = result.stdout.trim().split(/\r?\n/)[0].trim();
		const delResult = await this._execCm(['label', 'delete', name]);
		if (delResult.exitCode !== 0) {
			throw new Error(`cm label delete failed (exit ${delResult.exitCode}): ${delResult.stderr || delResult.stdout}`);
		}
	}

	// Phase 5 — File history + annotate
	async getFileHistory(path: string): Promise<FileHistoryEntry[]> {
		// Note: `cm history` does NOT support --dateformat (only `cm find` does).
		// Dates will be in the OS locale format.
		// Note: `cm history` does NOT support {type} — only {date}, {changesetid},
		// {branch}, {comment}, {owner}, {id}, {repository}, {server}, etc.
		// {comment} is placed last so comments containing '#' don't corrupt parsing.
		//
		// F10 fix: pass `--moveddeleted` so cm includes move and delete revisions
		// in the result. Without it, history for a file that was renamed at any
		// point silently truncates at the rename — and revisions on sibling
		// feature branches that touch the file via a move/delete operation are
		// invisible (the 2026-05-21 EnemyAIController.cs report).
		const result = await this._execCm([
			'history', path, '--moveddeleted',
			'--format={changesetid}#{branch}#{owner}#{date}#{comment}',
		]);
		if (result.exitCode !== 0) {
			throw new Error(`cm history failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		const lines = result.stdout.split(/\r?\n/).filter(l => l.length > 0);
		return lines.map(parseHistoryLine).filter((h): h is FileHistoryEntry => h !== undefined);
	}

	async getBlame(path: string): Promise<BlameLine[]> {
		// Use an explicit format so we get a reliable, delimited output to parse.
		// Default cm annotate output has variable whitespace padding and embeds the
		// changeset inside `br:/path#NNN`, which is fragile to parse.
		// Note: `cm annotate` does NOT support --dateformat (only `cm find` does).
		// Dates will be in the OS locale format.
		const result = await this._execCm([
			'annotate', path,
			'--format={line}\u001f{changeset}\u001f{owner}\u001f{date}\u001f{content}',
		]);
		if (result.exitCode !== 0) {
			throw new Error(`cm annotate failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		return parseAnnotateOutput(result.stdout);
	}

	// Phase 6 — Undo checkout
	async undoCheckout(paths: string[]): Promise<string[]> {
		if (paths.length === 0) return [];
		// -a / --all is REQUIRED to revert CH (locally modified) files. Without it
		// cm undocheckout is a silent no-op on CH files and only reverts CO (checkedOut)
		// state. --silent suppresses GUI confirmation dialogs.
		const args = ['undocheckout', '-a', '--silent', ...paths];
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm undocheckout failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		// Surface cm output even on success — Plastic can exit 0 while skipping files
		// (locked in another workspace, parent dir not checked out, etc.).
		const stdoutSnippet = result.stdout.trim().slice(0, 500);
		const stderrSnippet = result.stderr.trim().slice(0, 500);
		log(`Undo checkout: ${paths.length} file(s) requested${stdoutSnippet ? ` | stdout: ${stdoutSnippet}` : ''}${stderrSnippet ? ` | stderr: ${stderrSnippet}` : ''}`);
		return paths;
	}

	// Phase 7 — Add private files to source control
	async addToSourceControl(paths: string[]): Promise<string[]> {
		if (paths.length === 0) return [];
		// cm add adds private (untracked) files to source control, making them AD (added).
		// This is required before they can be checked in.
		const args = ['add', ...paths];
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm add failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		log(`Added to source control: ${paths.length} file(s)`);
		return paths;
	}

	async removeFromSourceControl(paths: string[]): Promise<string[]> {
		if (paths.length === 0) return [];
		// cm remove marks controlled files for deletion (LD → DE).
		// Required before checkin can commit locally-deleted files.
		const args = ['remove', ...paths];
		const result = await this._execCm(args);
		if (result.exitCode !== 0) {
			throw new Error(`cm remove failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
		}
		log(`Marked for deletion: ${paths.length} file(s)`);
		return paths;
	}

	// Phase 7 — get base revision content for backup.
	//
	// 0.5.2 (F17 follow-up): routes through the same byte-accurate
	// `catRevision` path as getFileContent. The previous implementation used
	// `cm cat <path> --raw` + `Buffer.from(stdout, 'binary')` which corrupted
	// multi-byte UTF-8 the same way getFileContent did (GitHub #1). Anything
	// that depended on getBaseRevisionContent — backup file contents in
	// `executeDestructiveRevert`, base-side bytes in `getWorkcopyDiff` — was
	// silently degraded for non-ASCII files. Unified through catRevision so
	// both call sites benefit from the `--file=<temp>` round trip.
	async getBaseRevisionContent(path: string): Promise<Buffer | null> {
		// Resolve workspace HEAD and cat at that changeset so we get the
		// loaded base — `cm cat <path>` with no revspec returns the working
		// copy on cm versions where `item` is normalised differently, which
		// silently corrupts backups (post-revert restore would write back the
		// post-edit content, not the base). Falls back to bare cat only when
		// HEAD resolution fails entirely.
		const head = await this.getCurrentChangesetId();
		if (head !== undefined) {
			const serverPath = path.startsWith('/') ? path : '/' + path;
			const fromHead = await this.catAtChangeset(serverPath, String(head));
			if (fromHead && fromHead.length > 0) return Buffer.from(fromHead);
		}
		const bytes = await this.catRevision(path, path);
		return bytes ? Buffer.from(bytes) : null;
	}

	// C5 — Headless-safe working-copy diff (replaces the unsafe `cm diff <path>`
	// spawn that C1's guard rejects). 0.5.2 adds `against` for F17: lets
	// callers compare workcopy against a merge contributor (src/dst) instead
	// of the workspace base, so post-merge auditing can answer "what src-side
	// changes did the auto-resolution drop?".
	async getWorkcopyDiff(path: string, against: WorkcopyDiffAgainst = 'base'): Promise<WorkcopyDiff> {
		// Resolve the comparison side — either the workspace base (default)
		// or a contributor revspec from the persisted last-merge record.
		let comparison: Buffer;
		let comparisonRevSpec: string | undefined;
		let label: string;

		if (against === 'base') {
			const base = await this.getBaseRevisionContent(path);
			if (!base) {
				throw new Error(`Could not fetch base revision for "${path}". File may be private or the path is wrong.`);
			}
			comparison = base;
			label = 'base revision';
		} else {
			// F17: look up the path in the persisted merge record, fetch the
			// requested contributor's content via getFileContent.
			const root = this._workspaceRoot();
			if (!root) {
				throw new Error(`against='${against}' requires a workspace root.`);
			}
			const record = await readPendingMerge(root);
			if (!record) {
				throw new Error(`against='${against}' requires a pending merge record. Run executeMerge first or pass against='base'.`);
			}
			const all = [...record.conflicts, ...record.autoResolved];
			const norm = (p: string): string => p.toLowerCase().replace(/\\/g, '/');
			const target = norm(path);
			const conflict = all.find((c) =>
				norm(c.path) === target ||
				norm(c.path).endsWith('/' + target) ||
				target.endsWith('/' + norm(c.path)),
			);
			if (!conflict) {
				throw new Error(
					`Path "${path}" is not tracked in the most recent merge. ` +
					`Available: ${all.map((c) => c.path).join(', ') || '(none)'}`,
				);
			}
			comparisonRevSpec = against === 'mergeSrc' ? conflict.srcRevSpec : conflict.dstRevSpec;
			// F22 (D3, 0.7.0): MergeConflictInfo stores src/dst as bare
			// `cs:N` revspecs. Passing those straight to getFileContent
			// hits `cm cat cs:N` which cats the WHOLE CHANGESET, not the
			// specific file — Plastic responds with "Could not fetch
			// cs:1256" and the call fails. Combine the cs:N with the
			// conflict's path so we hit catAtChangeset's resolveRevisionId
			// path instead.
			const fetchRevSpec = /^cs:\d+$/.test(comparisonRevSpec)
				? `serverpath:${conflict.path.startsWith('/') ? '' : '/'}${conflict.path}#${comparisonRevSpec}`
				: comparisonRevSpec;
			const bytes = await this.getFileContent(fetchRevSpec);
			if (!bytes) {
				throw new Error(`Could not fetch ${comparisonRevSpec} for "${conflict.path}".`);
			}
			comparison = Buffer.from(bytes);
			label = against === 'mergeSrc' ? `src (${comparisonRevSpec})` : `dst (${comparisonRevSpec})`;
		}

		// Read working copy from disk. Honor the scoped workspace root so
		// callers can pass either workspace-relative or absolute paths.
		const wsRoot = this._workspaceRoot();
		const { readFile } = await import('fs/promises');
		const { isAbsolute, join } = await import('path');
		const absPath = isAbsolute(path) ? path : wsRoot ? join(wsRoot, path) : path;

		let workcopy: Buffer;
		try {
			workcopy = await readFile(absPath);
		} catch (err) {
			throw new Error(`Could not read working copy at "${absPath}": ${err instanceof Error ? err.message : String(err)}`);
		}

		const baseResult = {
			path,
			against,
			workcopyBytes: workcopy.length,
			comparisonBytes: comparison.length,
			...(comparisonRevSpec ? { comparisonRevSpec } : {}),
		};

		// Byte-identical → no diff to produce.
		if (workcopy.equals(comparison)) {
			return { ...baseResult, unchanged: true, isBinary: false, diff: '' };
		}

		// Binary heuristic: a NUL byte in the first 8 KB of either side means
		// we won't try to produce text diff (output would be garbage). The
		// caller still learns that something changed via `unchanged: false`.
		const looksBinary = hasNullByte(workcopy.subarray(0, 8192)) || hasNullByte(comparison.subarray(0, 8192));
		if (looksBinary) {
			return { ...baseResult, unchanged: false, isBinary: true, diff: '' };
		}

		// Unified-diff via the `diff` package. Use the same path on both sides
		// so consumers can apply the patch to either copy without rewriting paths.
		const { createTwoFilesPatch } = await import('diff');
		const patch = createTwoFilesPatch(
			path,
			path,
			comparison.toString('utf8'),
			workcopy.toString('utf8'),
			label,
			'working copy',
		);
		return { ...baseResult, unchanged: false, isBinary: false, diff: patch };
	}

	// Phase 5 — Merges
	//
	// Both checkMergeAllowed (preview) and executeMerge (execute) route their
	// raw cm output through `mergeParser`. This is the F1+F2 fix:
	//   - F1: parseMergePreview throws MergeParseError on usage banners, so
	//     a fictional flag like `--preview` can no longer return help text
	//     dressed up as conflicts.
	//   - F2: parseMergeExecute surfaces EVERY FILE_CONFLICT regardless of
	//     exit code, and populates mergedPaths from DO_* events so callers
	//     can see destination-bias auto-resolved files that `cm status` hides.
	//
	// The headless guard (C1) further injects --machinereadable,
	// --fieldseparator, --endlineseparator on every merge invocation, so
	// callers don't have to pass them explicitly.

	async checkMergeAllowed(sourceBranch: string, targetBranch: string): Promise<MergeReport> {
		// Plastic's real preview command is `cm merge <src> --to=<dst>` WITHOUT
		// `--merge`. Without `--merge` the engine dry-runs and lists APPLY /
		// FILE_SRC / FILE_CONFLICT events without touching the workspace.
		const args = ['merge', sourceBranch, '--to=' + targetBranch];
		const result = await this._execCm(args);
		try {
			return parseMergePreview(result.stdout, result.stderr, result.exitCode);
		} catch (err) {
			if (err instanceof MergeParseError) {
				log(`[checkMergeAllowed] parser rejected output: ${err.message}`);
				throw new Error(`cm merge preview failed: ${err.message}. Raw output (first 500): ${err.rawOutput.slice(0, 500)}`);
			}
			throw err;
		}
	}

	// Phase 5 — Locks (lock rules require REST API)
	async listLockRules(): Promise<LockRuleInfo[]> { throw new NotSupportedError('listLockRules', this.name); }
	async createLockRule(): Promise<LockRuleInfo> { throw new NotSupportedError('createLockRule', this.name); }
	async deleteLockRules(): Promise<void> { throw new NotSupportedError('deleteLockRules', this.name); }
	async deleteLockRulesForRepo(): Promise<void> { throw new NotSupportedError('deleteLockRulesForRepo', this.name); }
	async releaseLocks(): Promise<void> { throw new NotSupportedError('releaseLocks', this.name); }

	/**
	 * Enumerate active locks via `cm lock list`. The OpenAPI spec exposes
	 * only DELETE on /locks, so this is the only path to a list — the REST
	 * backend throws NotSupportedError for the same call.
	 *
	 * Defensive against cm version drift: we ask for `--smartlocks`+`--format`
	 * to get a stable layout, fall back to bare `cm lock list` when cm
	 * doesn't recognise the flags. If parsing fails entirely we return an
	 * empty array — the caller (P5 UI) treats empty as "fall back to manual
	 * ID entry" so the worst case is the old UX, not a hard error.
	 */
	async listLocks(): Promise<LockInfo[]> {
		// Preferred shape: --format gives us a stable pipe-delimited layout
		// that survives cm version changes. Fields chosen to mirror the
		// REST LockModel as closely as cm reports them.
		const formatSpec = '{item}|{branch}|{owner}|{date}|{path}|{type}';
		const tryFormatted = await this._execCm(['lock', 'list', `--format=${formatSpec}`])
			.catch(() => undefined);

		if (tryFormatted && tryFormatted.exitCode === 0) {
			const parsed = parseLockListFormatted(tryFormatted.stdout);
			if (parsed.length > 0 || tryFormatted.stdout.trim() === '') return parsed;
		}

		// Fallback: bare output. Older Plastic versions accept `cm lock list`
		// with no format flag and emit human-readable lines.
		const bare = await this._execCm(['lock', 'list']).catch(() => undefined);
		if (!bare || bare.exitCode !== 0) {
			log('[listLocks] cm lock list failed or unsupported; returning empty list');
			return [];
		}
		return parseLockListBare(bare.stdout);
	}

	async executeMerge(
		sourceBranch: string,
		targetBranch: string,
		comment?: string,
		strategy: MergeStrategy = 'threeWayAuto',
		options: import('./types').ExecuteMergeOptions = {},
	): Promise<MergeResult> {
		// Preview-first guard: refuse to execute conflicting merges under any
		// strategy that doesn't EXPLICITLY tell cm how to resolve text conflicts.
		//
		// Why this is mandatory:
		//   Plastic's `cm merge` ALWAYS launches the configured mergetool (the
		//   one registered in ~/AppData/Local/plastic4/client.conf — typically
		//   `plastic xmerge`) when it can't auto-resolve a file. `--nointeractiveresolution`
		//   only blocks cm's OWN in-process prompts; it does NOT block the
		//   externally-registered mergetool from launching as a child process.
		//   We have no portable way to suppress that launch headlessly.
		//
		//   The 2026-05-21 user report on Screenshot_101 showed mergetool windows
		//   accumulating in the taskbar after C2 integration tests ran with
		//   strategy='threeWayAuto'. cm itself returned exit 0 and our tests
		//   passed, but the mergetool spawned as an orphan process the user had
		//   to dismiss by hand.
		//
		// Safe strategies (no preview needed):
		//   - keepSource     → --keepsource    : cm takes src wholesale, no mergetool.
		//   - keepDestination → --keepdestination : cm takes dst wholesale, no mergetool.
		//
		// Strategies that route through preview-first:
		//   - threeWayAuto / manual : run checkMergeAllowed, return conflicts if
		//                              any exist, only execute when preview is clean.
		const needsPreflightConflictCheck = strategy === 'manual' || strategy === 'threeWayAuto';
		const needsProtectedPathsCheck = !!(options.protectedPaths && options.protectedPaths.length > 0);
		const wantPreview = needsPreflightConflictCheck || needsProtectedPathsCheck;
		let preview: MergeReport | undefined;
		let protectedPathsViolations: string[] | undefined;

		if (wantPreview) {
			preview = await this.checkMergeAllowed(sourceBranch, targetBranch);
			// F13 (0.5.2 migration): run protectedPaths check inside the
			// backend so VS Code commands and MCP tools both get the guard.
			if (needsProtectedPathsCheck && options.protectedPaths) {
				protectedPathsViolations = findProtectedPathViolations(preview, options.protectedPaths);
				if (protectedPathsViolations.length > 0 && options.protectedPathsAction === 'abort') {
					return {
						changesetId: 0,
						conflicts: [],
						autoResolved: [],
						mergedPaths: [],
						protectedPathsViolations,
						aborted: true,
						abortReason: `Merge would delete ${protectedPathsViolations.length} path(s) matching protectedPaths globs. Aborted per protectedPathsAction='abort'.`,
					};
				}
			}
			if (needsPreflightConflictCheck && preview.conflicts.length > 0) {
				return {
					changesetId: 0,
					conflicts: preview.conflicts,
					autoResolved: [],
					mergedPaths: [],
					...(protectedPathsViolations && protectedPathsViolations.length > 0
						? { protectedPathsViolations }
						: {}),
				};
			}
			// No conflicts (or strategy is keepSource/keepDestination which
			// always executes) — fall through to execute.
		}

		const args = ['merge', sourceBranch, '--to=' + targetBranch, '--merge'];
		// F17 (D4, 0.7.0): ask cm to emit per-hunk contributor lines so we
		// can persist them into the merge record. Non-destructive — the flag
		// only adds output; older cm versions that don't recognise it will
		// either ignore it or emit a banner (in which case the existing
		// parser surfaces no contributor events and the surface degrades
		// gracefully to "no per-hunk data").
		args.push('--printcontributors');
		if (comment) args.push(`-c=${comment}`);

		// Map strategy to Plastic's conflict-resolution flags.
		//
		// IMPORTANT: --automaticresolution=<conflict-types> is for DIRECTORY
		// conflicts only — passing 'src' there to resolve text-file conflicts
		// is what made the v0.4.x code hang. The correct flags for text
		// conflicts are --keepsource and --keepdestination.
		switch (strategy) {
			case 'keepSource':
				args.push('--keepsource');
				break;
			case 'keepDestination':
				args.push('--keepdestination');
				break;
			case 'threeWayAuto':
				// Plastic's default — attempt 3-way text merge. If the merge
				// can't be cleanly resolved, --nointeractiveresolution (injected
				// by the C1 guard) forces cm to surface the conflict and exit
				// rather than open the mergetool. Note that text conflicts
				// where the 3-way algorithm succeeds will still resolve cleanly.
				break;
			case 'manual':
				// Unreachable after the early-return above, but kept for
				// exhaustiveness. The early-return prevents the hang.
				break;
		}

		const result = await this._execCm(args);
		let mergeResult;
		try {
			mergeResult = parseMergeExecute(result.stdout, result.stderr, result.exitCode, strategy);
		} catch (err) {
			if (err instanceof MergeParseError) {
				log(`[executeMerge] parser rejected output: ${err.message}`);
				throw new Error(`cm merge failed: ${err.message}. Raw output (first 500): ${err.rawOutput.slice(0, 500)}`);
			}
			throw err;
		}

		// F6+F9 persistence: write the merge record so `bpscm_list_pending_merges`
		// / `bpscm_status includeRecentMerge` / `bpscm_get_merge_contributors`
		// can act on it later. Skip when nothing actually moved (e.g. preview-
		// rejection paths never reach here, but defensively guard against
		// no-op merges that the engine reports cleanly).
		const root = this._workspaceRoot();
		if (root && (mergeResult.changesetId > 0 || mergeResult.mergedPaths.length > 0)) {
			await writePendingMerge(root, {
				sourceBranch,
				targetBranch,
				strategy,
				changesetId: mergeResult.changesetId,
				conflicts: mergeResult.conflicts,
				autoResolved: mergeResult.autoResolved,
				mergedPaths: mergeResult.mergedPaths,
				...(mergeResult.mergeHunksByPath
					? { mergeHunksByPath: mergeResult.mergeHunksByPath }
					: {}),
			});
		}

		// F7 (0.5.2 migration): Unity reimport warning lives in MergeResult
		// now so VS Code and MCP both surface it without duplicating logic.
		const unityReimportWarning = buildMergeUnityReimportWarning(mergeResult.mergedPaths);
		if (unityReimportWarning) mergeResult.unityReimportWarning = unityReimportWarning;
		if (protectedPathsViolations && protectedPathsViolations.length > 0) {
			mergeResult.protectedPathsViolations = protectedPathsViolations;
		}

		// F24 (D3, 0.7.0): when the strategy was a wholesale-take, mark each
		// autoResolved entry whose discarded side had real content vs the
		// ancestor. The conservative signal: any conflict the parser surfaced
		// HAD edits on both sides (else cm wouldn't have flagged it), so a
		// wholesale take by definition drops one side's edits. Set
		// discardedSideHasDelta true on every keepSource/keepDestination
		// autoResolved entry, and surface a top-level warning so the
		// "auto-resolved" name doesn't read more benignly than reality.
		if ((strategy === 'keepSource' || strategy === 'keepDestination') && mergeResult.autoResolved.length > 0) {
			for (const entry of mergeResult.autoResolved) {
				// Only tag wholesale-take resolutions. threeWay / manual
				// entries that happen to share an autoResolved bucket would
				// have already integrated both sides — leave them alone.
				if (entry.resolution === 'source' || entry.resolution === 'destination') {
					entry.discardedSideHasDelta = true;
				}
			}
			const droppedCount = mergeResult.autoResolved.filter((e) => e.discardedSideHasDelta).length;
			if (droppedCount > 0) {
				const droppedSide = strategy === 'keepSource' ? 'destination' : 'source';
				const auditFlag = strategy === 'keepSource' ? 'mergeDst' : 'mergeSrc';
				mergeResult.discardedSideWarning =
					`${droppedCount} file(s) had ${droppedSide}-side changes discarded by ${strategy} (wholesale-file take, NOT a hunk-level merge). ` +
					`Review with bpscm_workcopy_diff(path, against: '${auditFlag}') for each entry in autoResolved[] to see what was dropped.`;
			}
		}

		// D1 / F23 (0.7.0): when the merge commits a new changeset on the
		// branch the workspace is currently on, Plastic does NOT advance the
		// workspace's configured changeset on its own. Files on disk match
		// the new merge state, but `cm wi` still reports the old base — and
		// the next checkin errors with MERGE_NEEDED. Follow up with
		// `cm update` and report the outcome via `workspaceState`. Only run
		// the advance when a new changeset was actually created — strategy
		// previews + protectedPaths-abort + workspace-merge (no commit)
		// paths leave changesetId at 0 and `workspaceState` undefined.
		if (mergeResult.changesetId > 0) {
			await this.advanceWorkspaceAfterMerge(mergeResult, targetBranch);
		}

		return mergeResult;
	}

	/**
	 * Run the post-merge `cm update` and tag `MergeResult.workspaceState`
	 * with the outcome. Only mutates `mergeResult`; never throws — a failed
	 * advance is reported, not surfaced as an error, because the merge
	 * itself succeeded and the caller needs the changesetId regardless.
	 *
	 * F23 details: tried `cm update . --machinereadable` first (matches the
	 * existing `updateWorkspace` form). If the workspace base still hasn't
	 * advanced after that, try the explicit `-c=<changesetId>` form. If
	 * both fail, surface `'hybrid-needs-update'` so the caller knows the
	 * GUI's "Update Workspace" / "Switch workspace to HEAD" is the
	 * required next step.
	 */
	private async advanceWorkspaceAfterMerge(
		mergeResult: MergeResult,
		targetBranch: string,
	): Promise<void> {
		try {
			const currentBranch = await this.getCurrentBranch();
			if (!currentBranch || currentBranch !== targetBranch) {
				// Workspace is on a different branch; the new changeset isn't
				// the workspace's HEAD and we shouldn't touch its base.
				mergeResult.workspaceState = 'not-applicable';
				return;
			}

			const targetCs = mergeResult.changesetId;
			const baseBefore = await this.getCurrentChangesetId();
			if (baseBefore === targetCs) {
				// Already at the new merge cs — this branch was the source-bias
				// destination and cm somehow advanced on its own. Nothing to do.
				mergeResult.workspaceState = 'advanced';
				return;
			}

			log(`[advanceWorkspaceAfterMerge] base=cs:${baseBefore ?? '?'} → target cs:${targetCs}; running cm update`);
			const firstTry = await this._execCm(['update', '.', '--machinereadable']).catch(() => undefined);
			if (firstTry) {
				log(`[advanceWorkspaceAfterMerge] cm update . exit=${firstTry.exitCode}`);
			}

			let baseAfter = await this.getCurrentChangesetId();
			if (baseAfter === targetCs) {
				mergeResult.workspaceState = 'advanced';
				return;
			}

			// First attempt didn't advance — try the explicit changeset form.
			log(`[advanceWorkspaceAfterMerge] base still cs:${baseAfter ?? '?'} after cm update .; retrying with -c=${targetCs}`);
			const secondTry = await this._execCm(['update', '.', `-c=${targetCs}`, '--machinereadable']).catch(() => undefined);
			if (secondTry) {
				log(`[advanceWorkspaceAfterMerge] cm update . -c=${targetCs} exit=${secondTry.exitCode}`);
			}
			baseAfter = await this.getCurrentChangesetId();
			if (baseAfter === targetCs) {
				mergeResult.workspaceState = 'advanced';
				return;
			}

			mergeResult.workspaceState = 'hybrid-needs-update';
			mergeResult.workspaceStateWarning =
				`Merge committed as cs:${targetCs} but workspace base stayed at cs:${baseAfter ?? 'unknown'}. ` +
				`The next checkin will throw MERGE_NEEDED. Run Plastic's "Update Workspace" / "Switch workspace to HEAD" in the GUI, ` +
				`or invoke \`cm update . --changeset=${targetCs}\` from a shell, to recover.`;
			log(`[advanceWorkspaceAfterMerge] WARN ${mergeResult.workspaceStateWarning}`);
		} catch (err) {
			log(`[advanceWorkspaceAfterMerge] failed to determine post-merge state: ${err instanceof Error ? err.message : String(err)}`);
			mergeResult.workspaceState = 'unknown';
		}
	}

	// ── C3: Conflict surface (F6 + F9) ─────────────────────────────────

	async getPendingMerge() {
		const root = this._workspaceRoot();
		if (!root) return undefined;
		return readPendingMerge(root);
	}

	async getPendingMergeStatus(): Promise<import('./types').PendingMergeStatus> {
		const record = await this.getPendingMerge();
		if (record) return { record };
		// F14: even without a record, peek at status to detect "workspace has
		// merge state but no tracking" — e.g. a pre-0.5.0 merge or a manual
		// record deletion. Reuses the F3-parser's fromMerge flag.
		try {
			const status = await this.getStatus(false);
			const untrackedMergeFiles = status.changes
				.filter((c) => c.fromMerge)
				.map((c) => c.path);
			if (untrackedMergeFiles.length > 0) {
				return { untrackedMergeFiles };
			}
		} catch {
			// Status check is best-effort — return the bare empty status.
		}
		return {};
	}

	async clearPendingMerge(): Promise<void> {
		const root = this._workspaceRoot();
		if (!root) {
			throw new Error('Cannot clear pending merge: workspace root unknown.');
		}
		await clearPendingMerge(root);
	}

	async getMergeHunks(path: string): Promise<import('./types').MergeHunk[]> {
		const record = await this.getPendingMerge();
		if (!record) {
			throw new Error('No pending merge record found. Run executeMerge first.');
		}
		const all = [...record.conflicts, ...record.autoResolved];
		const norm = (p: string): string => p.toLowerCase().replace(/\\/g, '/');
		const target = norm(path);
		const match = all.find((c) =>
			norm(c.path) === target || norm(c.path).endsWith('/' + target) || target.endsWith('/' + norm(c.path)),
		);
		if (!match) {
			throw new Error(`No conflict tracked for path "${path}" in the most recent merge. Available: ${all.map((c) => c.path).join(', ') || '(none)'}`);
		}
		// Hunks are persisted keyed by the same path string the parser saw.
		// Try direct lookup, then case-insensitive scan, before giving up.
		const hunks = record.mergeHunksByPath?.[match.path];
		if (hunks) return hunks;
		if (record.mergeHunksByPath) {
			for (const [key, list] of Object.entries(record.mergeHunksByPath)) {
				if (norm(key) === norm(match.path)) return list;
			}
		}
		return [];
	}

	async getMergeContributors(path: string): Promise<MergeContributors> {
		const record = await this.getPendingMerge();
		if (!record) {
			throw new Error('No pending merge record found. Run executeMerge first.');
		}
		const all = [...record.conflicts, ...record.autoResolved];
		const norm = (p: string): string => p.toLowerCase().replace(/\\/g, '/');
		const target = norm(path);
		const match = all.find((c) =>
			norm(c.path) === target || norm(c.path).endsWith('/' + target) || target.endsWith('/' + norm(c.path)),
		);
		if (!match) {
			throw new Error(`No conflict tracked for path "${path}" in the most recent merge. Available: ${all.map((c) => c.path).join(', ') || '(none)'}`);
		}
		const pending = record.conflicts.includes(match);
		return {
			path: match.path,
			srcRevSpec: match.srcRevSpec,
			dstRevSpec: match.dstRevSpec,
			baseRevSpec: match.baseRevSpec,
			resolution: match.resolution,
			pending,
		};
	}

	async abortMerge(): Promise<AbortMergeResult> {
		const root = this._workspaceRoot();
		if (!root) {
			throw new Error('Cannot abort merge: workspace root unknown.');
		}
		const record = await readPendingMerge(root);
		if (!record) {
			throw new Error('No pending merge to abort.');
		}

		// Two cases:
		//   (1) The merge committed (changesetId > 0). We revert via a subtractive
		//       merge that creates a new changeset undoing the merge's effect.
		//       This is non-destructive — history is preserved, and the user can
		//       always re-merge later.
		//   (2) The merge didn't commit (changesetId === 0; would only happen in
		//       workspace-merge mode which we don't currently use). We undocheckout
		//       every mergedPath instead.
		if (record.changesetId > 0) {
			// Subtractive merge of the merge changeset itself.
			const subArgs = [
				'merge',
				`cs:${record.changesetId}`,
				'--subtractive',
				'--merge',
				`-c=Abort merge cs:${record.changesetId} (${record.sourceBranch} → ${record.targetBranch})`,
				'--keepsource',  // for any text conflicts the revert creates
			];
			const result = await this._execCm(subArgs);
			let revertingId = 0;
			if (result.exitCode === 0) {
				try {
					const parsed = parseMergeExecute(result.stdout, result.stderr, result.exitCode, 'keepSource');
					revertingId = parsed.changesetId;
				} catch {
					// Parser may not find a CHANGESET line if the subtractive merge produced none.
				}
			}
			await clearPendingMerge(root);
			return {
				revertedChangesetId: record.changesetId,
				revertingChangesetId: revertingId,
				mergedPathsRestored: record.mergedPaths,
				note: revertingId > 0
					? `Reverted cs:${record.changesetId} via subtractive merge cs:${revertingId}. Original merge changeset still exists in history.`
					: `Subtractive merge for cs:${record.changesetId} did not produce a new changeset; the merge may have already been reverted, or there were no effects to undo.`,
			};
		}

		// changesetId === 0 path — revert workspace files via undocheckout.
		if (record.mergedPaths.length > 0) {
			// undocheckout takes paths verbatim. The mergedPaths list may include
			// absolute paths (from DO_*) or server-relative paths (from APPLY).
			// undocheckout will fail on entries that aren't in CO state, which is
			// fine — we ignore individual failures.
			for (const p of record.mergedPaths) {
				await this._execCm(['undocheckout', p]).catch(() => { /* best-effort */ });
			}
		}
		await clearPendingMerge(root);
		return {
			revertedChangesetId: 0,
			revertingChangesetId: 0,
			mergedPathsRestored: record.mergedPaths,
			note: 'Pending merge record cleared. No committed changeset to revert.',
		};
	}

	/**
	 * D2 / F18 — clear an UNCOMMITTED in-flight merge.
	 *
	 * Detection: union of the persisted record AND any cm-reported
	 * `fromMerge=true` paths. Either signal alone is enough.
	 *
	 * Revert mechanism: `cm unco . -a --dependencies --machinereadable`. The
	 * `--dependencies` flag is what pass-4 / F19 documented as essential —
	 * bare `cm unco -a` partial-fails on moved-file pairs (UnitFormationPositionAuthoring.cs
	 * → UnitFormationAuthoring.cs) because Plastic refuses to unco one side
	 * without the other.
	 *
	 * Two-phase invocation (preview/confirm) matches the cleanStale pattern
	 * so the user can see what would be reverted before committing to it.
	 */
	async clearUncommittedMerge(
		opts: { confirm_bulk?: boolean } = {},
	): Promise<import('./types').ClearUncommittedMergeResult> {
		const root = this._workspaceRoot();
		if (!root) {
			throw new Error('Cannot clear uncommitted merge: workspace root unknown.');
		}

		// 1) Detect state: record + cm status fromMerge paths.
		const record = await readPendingMerge(root);
		const hadRecord = !!record && (record.changesetId === 0 || record.mergedPaths.length > 0);

		let untrackedMergeFiles: string[] = [];
		try {
			const status = await this.getStatus(false);
			untrackedMergeFiles = status.changes
				.filter((c) => c.fromMerge)
				.map((c) => c.path);
		} catch {
			// Best-effort — if status can't be read, fall back to record-only.
		}
		const hadUntrackedMergeFiles = untrackedMergeFiles.length > 0;

		// Aggregate the candidate path set so the preview can show what's
		// about to be touched without needing the user to spelunk cm status.
		const candidatePaths = new Set<string>();
		if (record) for (const p of record.mergedPaths) candidatePaths.add(p);
		for (const p of untrackedMergeFiles) candidatePaths.add(p);
		const samplePaths = Array.from(candidatePaths).slice(0, 10);
		const candidateCount = candidatePaths.size;

		// 2) Idempotent no-op when there's nothing to clear.
		if (!hadRecord && !hadUntrackedMergeFiles) {
			return {
				cleared: false,
				previewOnly: false,
				revertedCount: 0,
				samplePaths: [],
				hadRecord: false,
				hadUntrackedMergeFiles: false,
				note: 'No pending merge state to clear. Workspace is already clean.',
			};
		}

		// 3) Preview mode — return counts + sample, do NOT touch the workspace.
		if (!opts.confirm_bulk) {
			return {
				cleared: false,
				previewOnly: true,
				revertedCount: candidateCount,
				samplePaths,
				hadRecord,
				hadUntrackedMergeFiles,
				note: `Would clear ${candidateCount} merge-touched file(s) via 'cm unco . -a --dependencies'. ` +
					`Re-invoke with confirm_bulk=true to execute.`,
			};
		}

		// 4) Execute. The wholesale `cm unco . -a --dependencies` reverts
		// every CO/CP/DE/MV/AD in the workspace — including any that
		// AREN'T merge-touched. The caller authorized this via confirm_bulk;
		// the destructive scope is documented in the schema.
		log(`[clearUncommittedMerge] running cm unco . -a --dependencies (candidate count=${candidateCount})`);
		const result = await this._execCm(['unco', '.', '-a', '--dependencies', '--machinereadable']);

		let revertedCount = candidateCount;
		if (result.exitCode === 0) {
			// Best-effort: count newline-separated entries in stdout; cm's
			// undocheckout output isn't strictly specified across versions.
			const lines = result.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
			if (lines.length > 0) revertedCount = lines.length;
		} else {
			log(`[clearUncommittedMerge] cm unco exit ${result.exitCode}: ${result.stderr || result.stdout}`);
			throw new Error(
				`cm unco . -a --dependencies failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
			);
		}

		// 5) Clear the tracking record if it existed.
		if (hadRecord) {
			await clearPendingMerge(root);
		}

		return {
			cleared: true,
			previewOnly: false,
			revertedCount,
			samplePaths,
			hadRecord,
			hadUntrackedMergeFiles,
			note: `Cleared uncommitted merge state: ${revertedCount} file(s) reverted via cm unco --dependencies` +
				(hadRecord ? `; pending-merge record (.plastic/bpscm/last-merge.json) deleted.` : '.'),
		};
	}
}

/**
 * Parses the stdout of `cm diff` into structured diff items.
 *
 * The `cm` CLI produces different output formats depending on the flags used,
 * the Plastic SCM version, and the platform (Windows vs Unix path separators).
 * This function handles 6 known formats, tried in priority order so that more
 * specific patterns match before more general ones.
 *
 * Formats handled (in match order):
 *  1. Machine-readable full-word status: `Added /path/to/file`
 *  2. Tab-separated status+path (either column order): `A\t/path` or `/path\tA`
 *  3a. Single-char move with two quoted paths: `M "old" "new"`
 *  3b. Single-char status with a quoted path: `C "path"`
 *  3c. Single-char status with an unquoted path: `A path`
 *  4. Bare absolute path (no status prefix, defaults to "changed")
 */
function parseDiffOutput(stdout: string): ChangesetDiffItem[] {
	const lines = stdout.split(/\r?\n/).filter(l => l.length > 0);
	const items: ChangesetDiffItem[] = [];
	for (const line of lines) {
		// Format 0 — Pipe-separated `{path}|{status}` from `cm diff --format=`.
		// This is what `getChangesetDiff` requests for the two-revspec form.
		// Path may be quoted when it contains backslashes or spaces; status
		// is a single letter (A/C/D/M). Greedy `(.*)` deliberately matches
		// the LAST pipe so a `|` inside a filename doesn't split the line.
		// Examples:
		//   "src/some folder/file.cs"|C
		//   src/foo.cs|A
		const match0 = line.match(/^(.*)\|([ACDM])$/);
		if (match0) {
			let path = match0[1];
			if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) {
				path = path.substring(1, path.length - 1);
			}
			items.push({ path: normalizePath(path.trim()), type: classifyDiffType(match0[2]) });
			continue;
		}

		// Format 1 — Machine-readable full-word prefix.
		// Produced by `cm diff --machinereadable` on modern Plastic SCM versions.
		// Matches lines like: "Added /src/foo.ts", "Deleted /old/bar.cs"
		const match1 = line.match(/^(Added|Changed|Deleted|Moved)\s+(.+)$/i);
		if (match1) {
			items.push({ path: match1[2].trim(), type: classifyDiffType(match1[1]) });
			continue;
		}

		// Format 2 — Tab-separated columns.
		// Some cm versions or custom format strings produce "status\tpath" or "path\tstatus".
		// We detect which column holds the status by checking if it matches a known type token
		// (A/C/D/M or the full word). If neither column is a recognizable status, we fall
		// through and treat the first column as the path with a default type of "changed".
		if (line.includes('\t')) {
			const parts = line.split('\t');
			if (parts.length >= 2) {
				const type1 = classifyDiffType(parts[0]);
				const type2 = classifyDiffType(parts[1]);
				if (type1 !== 'changed' || parts[0].match(/^(A|C|D|M|Added|Changed|Deleted|Moved)$/i)) {
					items.push({ path: parts.slice(1).join('\t').trim(), type: type1 });
				} else if (type2 !== 'changed' || parts[1].match(/^(A|C|D|M|Added|Changed|Deleted|Moved)$/i)) {
					items.push({ path: parts[0].trim(), type: type2 });
				} else {
					// Both look like paths, treat first as path
					items.push({ path: parts[0].trim(), type: 'changed' });
				}
				continue;
			}
		}

		// Format 3a — Move operation with two quoted paths.
		// Produced when `cm diff` reports a file rename/move on Windows.
		// Example: M "src\old\file.cs" "src\new\file.cs"
		// We extract the destination (second) path and normalize backslashes.
		const matchMove = line.match(/^([M])\s+"([^"]+)"\s+"([^"]+)"\s*$/);
		if (matchMove) {
			const newPath = normalizePath(matchMove[3].trim());
			items.push({ path: newPath, type: 'moved' });
			continue;
		}

		// Format 3b — Single-char status prefix with a quoted path.
		// Common on Windows where paths containing spaces are quoted.
		// Example: C "src\some path\file.cs"
		const match3 = line.match(/^([ACDM])\s+"([^"]+)"\s*$/);
		if (match3) {
			const path = normalizePath(match3[2].trim());
			items.push({ path, type: classifyDiffType(match3[1]) });
			continue;
		}

		// Format 3c — Single-char status prefix with an unquoted path.
		// Typical compact format on Unix or Windows paths without spaces.
		// Example: A src/newFile.ts
		const match3c = line.match(/^([ACDM])\s+(.+?)\s*$/);
		if (match3c) {
			const path = normalizePath(match3c[2].trim());
			items.push({ path, type: classifyDiffType(match3c[1]) });
			continue;
		}

		// Format 4 — Bare absolute path with no status indicator.
		// Fallback for output that only lists affected paths (Unix absolute or Windows drive letter).
		// Defaults to "changed" since no status information is available.
		if (line.startsWith('/') || line.match(/^[a-zA-Z]:\\/)) {
			items.push({ path: line.trim(), type: 'changed' });
		}
	}
	return items;
}

function classifyDiffType(s: string): 'added' | 'changed' | 'deleted' | 'moved' {
	const lower = s.trim().toLowerCase();
	if (lower === 'a' || lower === 'added' || lower.startsWith('add')) return 'added';
	if (lower === 'd' || lower === 'deleted' || lower.startsWith('del')) return 'deleted';
	if (lower === 'm' || lower === 'moved' || lower.startsWith('mov')) return 'moved';
	return 'changed';
}

function parseRevisionLine(line: string): ChangesetDiffItem | undefined {
	const parts = line.split('#');
	if (parts.length < 1 || !parts[0].trim()) return undefined;
	const path = parts[0].trim();
	// Skip repository root entries
	if (path === '/' || path === '\\') return undefined;
	const typeStr = (parts[1] || '').toLowerCase();
	const type = typeStr.includes('add') ? 'added'
		: typeStr.includes('del') ? 'deleted'
		: typeStr.includes('mov') ? 'moved'
		: 'changed';
	// cm find revision {type} returns 'dir' for directories, 'txt'/'bin' for files.
	// Only set isDirectory when true — keeps the object shape compatible with
	// callers that don't care about directory tagging.
	const item: ChangesetDiffItem = { path, type };
	if (typeStr === 'dir' || typeStr.includes('dir')) item.isDirectory = true;
	return item;
}

function buildChangesetQuery(branchName?: string, limit?: number): string {
	const parts: string[] = [];
	if (branchName) {
		parts.push(`where branch='${branchName}'`);
	}
	parts.push('order by changesetid desc');
	if (limit) {
		parts.push(`limit ${limit}`);
	}
	return parts.join(' ');
}

/**
 * Parse a record in the form `{id}#{branch}#{owner}#{date}#{parent}#{comment}`
 * where `comment` is the tail (may contain `#` and newlines). Used by
 * `findChangesetsTouchingPath` which prepends a `@@CS@@` marker so records can be
 * split deterministically even when comments span multiple lines.
 */
function parseChangesetRecord(rec: string): ChangesetInfo | undefined {
	const parts = rec.split('#');
	if (parts.length < 6) return undefined;
	const id = parseInt(parts[0], 10);
	if (!Number.isFinite(id)) return undefined;
	const parent = parseInt(parts[4], 10) || 0;
	const commentRaw = parts.slice(5).join('#').replace(/\r?\n$/, '');
	return {
		id,
		branch: parts[1],
		owner: parts[2],
		date: parts[3],
		comment: commentRaw || undefined,
		parent,
	};
}

function parseChangesetRecordNoParent(rec: string): ChangesetInfo | undefined {
	const parts = rec.split('#');
	if (parts.length < 5) return undefined;
	const id = parseInt(parts[0], 10);
	if (!Number.isFinite(id)) return undefined;
	const commentRaw = parts.slice(4).join('#').replace(/\r?\n$/, '');
	return {
		id,
		branch: parts[1],
		owner: parts[2],
		date: parts[3],
		comment: commentRaw || undefined,
		parent: id > 0 ? id - 1 : 0, // best-guess sequential parent
	};
}

/** Returns true if `buf` contains a NUL byte — heuristic for binary content. */
function hasNullByte(buf: Buffer | Uint8Array): boolean {
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

function parseBranchLine(line: string): BranchInfo | undefined {
	const parts = line.split('#');
	if (parts.length < 5) return undefined;

	const name = parts[0];
	return {
		name,
		id: parseInt(parts[1], 10) || 0,
		owner: parts[2],
		date: parts[3],
		comment: parts[4] || undefined,
		isMain: name === '/main' || name.endsWith('/main'),
	};
}

function parseStatusLine(line: string, scopedRoot?: string): NormalizedChange | undefined {
	const typeCode = line.substring(0, 2).trim();
	// F20 (D3, 0.7.0): cm status emits `LM <percent>% <src> <dst>` info
	// lines alongside the legitimate move/replace entry — a similarity
	// marker, NOT a file entry. Pre-fix the canonical-suffix regex
	// captured `LM 100% c:\old c:\new` straight into the path field
	// with a bogus `type: 'replaced'`. The real move appears on its own
	// MV line with sourcePath set; skip the LM marker outright.
	if (typeCode === 'LM') return undefined;
	const changeType = CM_CHANGE_TYPE_MAP[typeCode];
	if (!changeType) return undefined;

	let rest = line.substring(3);
	if (/^LM \d+%\s/.test(rest)) {
		// Second-code position emitted an LM marker even though the first
		// code was a real status (e.g. cm versions that compound RP + LM).
		// Skip — the legitimate entry is on another line.
		return undefined;
	}

	// cm status can emit compound type codes (e.g. "AD LD <path>" for added
	// then locally deleted, or "MV CO <oldPath> <newPath>" for moved + edited).
	// If the remainder starts with another known type code, consume it.
	// For non-move first codes the second code is more specific — use it.
	// For "MV X" the move semantics matter more downstream (dual-path parsing,
	// sourcePath capture, stale-detection bypass), so keep effectiveType='moved'.
	let effectiveType = changeType;
	const secondCode = rest.substring(0, 2).trim();
	if (secondCode.length === 2 && CM_CHANGE_TYPE_MAP[secondCode] && rest.charAt(2) === ' ') {
		if (changeType !== 'moved') {
			effectiveType = CM_CHANGE_TYPE_MAP[secondCode];
		}
		rest = rest.substring(3);
	}

	// F3 fix: cm --machinereadable status appends a multi-token merge-state
	// suffix that the prior parser mis-split into the path. Two shapes
	// occur (cm 11.x):
	//   <path> <True|False> NO_MERGES
	//   <path> <True|False> Merge from <N>
	// Peel the suffix from the right with a regex so the path keeps any
	// internal spaces (which matter for the two-path 'moved' format).
	let fromMerge: boolean | undefined;
	let mergeContext: string | undefined;
	let isDirStr: string;
	let filePath: string;

	const canonicalSuffix = rest.match(/^(.*) (True|False) (NO_MERGES|Merge from \d+)$/);
	if (canonicalSuffix) {
		filePath = canonicalSuffix[1];
		isDirStr = canonicalSuffix[2];
		const mergeToken = canonicalSuffix[3];
		fromMerge = mergeToken !== 'NO_MERGES';
		if (fromMerge) mergeContext = mergeToken;
	} else {
		// Fallback: line didn't match the canonical suffix. Use the old
		// two-trailing-token heuristic for resilience against cm version drift.
		const lastSpace = rest.lastIndexOf(' ');
		if (lastSpace < 0) return undefined;
		const beforeMerge = rest.substring(0, lastSpace);
		const secondLastSpace = beforeMerge.lastIndexOf(' ');
		if (secondLastSpace < 0) return undefined;
		isDirStr = beforeMerge.substring(secondLastSpace + 1);
		filePath = beforeMerge.substring(0, secondLastSpace);
	}
	if (!filePath) return undefined;

	// For moved files, filePath contains both old and new absolute paths joined by a space.
	// Split them using the workspace root as anchor (both paths start with it).
	let sourcePath: string | undefined;
	if (effectiveType === 'moved') {
		// Prefer the scoped root passed by the caller (context-aware backend);
		// fall back to the module global for legacy call sites.
		const root = scopedRoot ?? getCmWorkspaceRoot();
		if (root) {
			// cm.exe emits Windows-form paths — translate WSL-form root if needed.
			const normalizedRoot = normalizePath(wslToWindowsPath(root)).toLowerCase();
			const normalizedFilePath = normalizePath(filePath).toLowerCase();
			// Find the second occurrence of the workspace root in the path string
			const firstIdx = normalizedFilePath.indexOf(normalizedRoot);
			if (firstIdx >= 0) {
				const searchFrom = firstIdx + normalizedRoot.length;
				const secondIdx = normalizedFilePath.indexOf(normalizedRoot, searchFrom);
				if (secondIdx > 0) {
					const oldRaw = filePath.substring(firstIdx, secondIdx).trim();
					const newRaw = filePath.substring(secondIdx).trim();
					sourcePath = stripWorkspaceRoot(oldRaw, scopedRoot);
					filePath = newRaw;
				}
			}
		}
	}

	// cm status returns absolute paths — strip the workspace root to get relative paths
	filePath = stripWorkspaceRoot(filePath, scopedRoot);

	// Only log compound type codes and unparseable edge cases — skip routine lines
	if (effectiveType !== changeType) {
		log(`[parseStatusLine] compound code="${typeCode}+${secondCode}" path="${filePath}"`);
	}
	if (sourcePath) {
		log(`[parseStatusLine] moved: "${sourcePath}" → "${filePath}"`);
	}

	return {
		path: filePath,
		changeType: effectiveType,
		dataType: isDirStr === 'True' ? 'Directory' : 'File',
		sourcePath,
		...(fromMerge !== undefined ? { fromMerge } : {}),
		...(mergeContext ? { mergeContext } : {}),
	};
}

/**
 * Strip the workspace root prefix from an absolute path to produce a relative path.
 * Handles both forward and back slashes, case-insensitive on Windows.
 * Translates WSL-form roots (`/mnt/c/...`) to Windows form (`c:/...`) so paths
 * emitted by `cm.exe` can still match when the workspace root was stored in
 * Linux form (e.g. integration tests running from WSL Node).
 * Rejects paths that escape the workspace root (e.g., via ".." traversal).
 *
 * Callers that have a scoped workspace root (a CliBackend built with a
 * PlasticContext) should pass it explicitly; callers that rely on the
 * module global can omit it and the function falls back to
 * `getCmWorkspaceRoot()`.
 */
function stripWorkspaceRoot(filePath: string, scopedRoot?: string): string {
	const root = scopedRoot ?? getCmWorkspaceRoot();
	if (!root) return filePath;

	// Normalize separators and translate WSL form to Windows form for comparison.
	// cm.exe always emits Windows-form absolute paths, so the comparison target
	// must also be in Windows form regardless of how the caller stored the root.
	const normalizedPath = normalizePath(filePath);
	const normalizedRoot = normalizePath(wslToWindowsPath(root)).replace(/\/$/, '');

	// Case-insensitive comparison (Windows paths)
	if (normalizedPath.toLowerCase().startsWith(normalizedRoot.toLowerCase())) {
		let relative = normalizedPath.substring(normalizedRoot.length);
		if (relative.startsWith('/')) {
			relative = relative.substring(1);
		}

		// Reject paths that escape the workspace via ".." traversal
		if (relative.includes('..')) {
			log(`[stripWorkspaceRoot] rejected path with "..": "${filePath}"`);
			return filePath;
		}

		return relative;
	}

	return filePath;
}

function parseLabelLine(line: string): LabelInfo | undefined {
	const parts = line.split('#');
	if (parts.length < 5) return undefined;
	return {
		name: parts[0],
		id: parseInt(parts[1], 10) || 0,
		owner: parts[2],
		date: parts[3],
		changesetId: parseInt(parts[4], 10) || 0,
		comment: parts[5] || undefined,
	};
}

function parseHistoryLine(line: string): FileHistoryEntry | undefined {
	// Format: {changesetid}#{branch}#{owner}#{date}#{comment}
	// {comment} is the last field and may contain '#', so join remaining parts.
	// cm history does not provide a {type} field — default to 'changed'.
	const parts = line.split('#');
	if (parts.length < 4) return undefined;
	const csId = parseInt(parts[0], 10);
	if (isNaN(csId)) return undefined;
	return {
		revisionId: 0,
		changesetId: csId,
		branch: parts[1],
		owner: parts[2],
		date: parts[3],
		comment: parts.slice(4).join('#') || undefined,
		type: 'changed',
	};
}

function parseReviewLine(line: string): CodeReviewInfo | undefined {
	const parts = line.split('#');
	if (parts.length < 7) return undefined;

	const id = parseInt(parts[0], 10);
	if (isNaN(id)) return undefined;

	// Status comes prefixed with "Status " — strip it
	const rawStatus = parts[2];
	const status = rawStatus.startsWith('Status ')
		? rawStatus.substring(7) as ReviewStatus
		: rawStatus as ReviewStatus;

	const target = parts[6];
	const targetId = /^\d+$/.test(target) ? parseInt(target, 10) : 0;
	const assignee = parts[7]?.trim() || undefined;

	return {
		id,
		title: parts[1],
		status,
		owner: parts[3],
		created: parts[4],
		modified: parts[4],
		targetType: parts[5] as 'Branch' | 'Changeset',
		targetSpec: target,
		targetId,
		assignee,
		commentsCount: 0,
		reviewers: [],
	};
}

export function classifyComment(raw: string): { type: ReviewCommentType; text: string } {
	if (raw.startsWith('[status-reviewed]')) {
		return { type: 'StatusReviewed', text: raw.substring('[status-reviewed]'.length) };
	}
	if (raw.startsWith('[status-rework-required]')) {
		return { type: 'StatusReworkRequired', text: raw.substring('[status-rework-required]'.length) };
	}
	if (raw.startsWith('[status-under-review]')) {
		return { type: 'StatusUnderReview', text: raw.substring('[status-under-review]'.length) };
	}
	if (raw.startsWith('[description]')) {
		return { type: 'Comment', text: raw.substring('[description]'.length) };
	}
	return { type: 'Comment', text: raw };
}

export function parseReviewCommentXml(xml: string): ReviewCommentInfo[] {
	const comments: ReviewCommentInfo[] = [];
	const blockRegex = /<REVIEWCOMMENT>([\s\S]*?)<\/REVIEWCOMMENT>/g;
	let blockMatch: RegExpExecArray | null;

	while ((blockMatch = blockRegex.exec(xml)) !== null) {
		const block = blockMatch[1];

		const extractField = (tag: string): string => {
			const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
			return m ? m[1] : '';
		};

		const rawComment = extractField('COMMENT');

		// Filter out reviewer-request events
		if (rawComment.startsWith('[requested-review-from-')) {
			continue;
		}

		const id = parseInt(extractField('ID'), 10);
		const owner = extractField('OWNER');
		const date = extractField('DATE');
		const revisionId = parseInt(extractField('REVISIONID'), 10);
		const reviewId = parseInt(extractField('REVIEWID'), 10);
		const location = parseInt(extractField('LOCATION'), 10);

		const { type, text } = classifyComment(rawComment);

		const locationSpec = revisionId > 0 && location >= 0
			? `${revisionId}#${location}`
			: undefined;

		const itemName = revisionId > 0
			? `revid:${revisionId}`
			: undefined;

		comments.push({
			id,
			owner,
			text,
			type,
			timestamp: date,
			locationSpec,
			itemName,
		});
	}

	return comments;
}

export function extractReviewersFromComments(xml: string): ReviewerInfo[] {
	const reviewers = new Map<string, ReviewStatus>();
	const blockRegex = /<REVIEWCOMMENT>([\s\S]*?)<\/REVIEWCOMMENT>/g;
	let blockMatch: RegExpExecArray | null;

	while ((blockMatch = blockRegex.exec(xml)) !== null) {
		const block = blockMatch[1];

		const extractField = (tag: string): string => {
			const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
			return m ? m[1] : '';
		};

		const rawComment = extractField('COMMENT');
		const owner = extractField('OWNER');

		// Track reviewer additions
		const requestMatch = rawComment.match(/^\[requested-review-from-(.+)\]$/);
		if (requestMatch) {
			const user = requestMatch[1];
			if (!reviewers.has(user)) {
				reviewers.set(user, 'Under review');
			}
			continue;
		}

		// Track status changes by the comment owner
		if (rawComment.startsWith('[status-reviewed]')) {
			reviewers.set(owner, 'Reviewed');
		} else if (rawComment.startsWith('[status-rework-required]')) {
			reviewers.set(owner, 'Rework required');
		}
	}

	return Array.from(reviewers.entries()).map(([name, status]) => ({
		name,
		status,
		isGroup: false,
	}));
}

/**
 * Parse `cm lock list --format={item}|{branch}|{owner}|{date}|{path}|{type}`.
 *
 * Lines that don't match the expected pipe layout are skipped — this is the
 * defensive case for cm versions that ignore the --format flag or emit
 * extra header/footer text alongside the data rows.
 *
 * Returns `{}` (empty array) when no rows parse; callers treat that as
 * "fall back to manual ID entry" rather than a hard error.
 */
export function parseLockListFormatted(stdout: string): LockInfo[] {
	const out: LockInfo[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const parts = line.split('|');
		// Expect 6 fields, but a path containing '|' would expand the array —
		// take the first 4 as item|branch|owner|date and re-join the rest.
		if (parts.length < 5) continue;
		const itemRaw = parts[0]?.trim();
		const branch = parts[1]?.trim() || undefined;
		const owner = parts[2]?.trim() || '';
		const date = parts[3]?.trim() || '';
		const typeField = parts[parts.length - 1]?.trim() || '';
		const path = parts.slice(4, -1).join('|').trim() || parts[4]?.trim() || '';
		const itemId = Number.parseInt(itemRaw ?? '', 10);
		if (!Number.isFinite(itemId) || itemId <= 0) continue;
		const status = typeField.toLowerCase().includes('retain') ? 'Retained' : 'Locked';
		out.push({
			itemId,
			name: path,
			owner,
			date,
			branch,
			status,
		});
	}
	return out;
}

/**
 * Best-effort parser for bare `cm lock list` output (no --format flag).
 *
 * Plastic prints locks in a tabular form whose exact columns vary between
 * versions, so we extract what we can per line: the leading integer (item id),
 * a path-like token, and an owner-like token. Anything we can't parse is
 * silently dropped — the UI fallback handles the empty case.
 */
export function parseLockListBare(stdout: string): LockInfo[] {
	const out: LockInfo[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		// Skip header lines ("ItemId Status Owner..." etc.).
		if (/^\s*ItemId\b/i.test(line)) continue;
		const tokens = line.trim().split(/\s+/);
		if (tokens.length < 2) continue;
		const itemId = Number.parseInt(tokens[0], 10);
		if (!Number.isFinite(itemId) || itemId <= 0) continue;

		// Find the right-most path-like token (contains a '/' or '\\').
		let pathToken = '';
		for (let i = tokens.length - 1; i >= 0; i--) {
			if (tokens[i].includes('/') || tokens[i].includes('\\')) {
				pathToken = tokens[i];
				break;
			}
		}
		// Owner heuristic: first token that looks like an email or a bare username
		// and isn't the path.
		let owner = '';
		for (const t of tokens.slice(1)) {
			if (t === pathToken) continue;
			if (/@/.test(t) || /^[A-Za-z][A-Za-z0-9._-]+$/.test(t)) {
				owner = t;
				break;
			}
		}

		out.push({
			itemId,
			name: pathToken,
			owner,
			date: '',
		});
	}
	return out;
}

/**
 * Pull a workspace-relative path out of a single `cm update --machinereadable`
 * output line, or return undefined for non-progress lines.
 *
 * Y3 (0.5.3): cm update's machine-readable output emits one line per touched
 * file plus the occasional STATUS / Total / conflict line. The progress UI
 * cares only about the touched-file lines — everything else (headers, totals,
 * conflicts) is intentionally skipped so the user sees a clean per-file
 * progression.
 *
 * Format observed in 0.5.x cm versions:
 *   `<path>` — bare relative path
 *   `STATUS …` — phase headers
 *   `Total …` — summary footer
 *   `*<path>` / `?<path>` — conflict / problem markers (skipped for progress)
 */
export function parseUpdateProgressLine(line: string): string | undefined {
	const trimmed = line.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith('STATUS ')) return undefined;
	if (trimmed.startsWith('Total ')) return undefined;
	if (/^conflict/i.test(trimmed)) return undefined;
	// Skip lines that don't look like a path at all — bare numbers, error
	// markers, etc. The simplest signal: contains a slash or a dot. cm's
	// `--machinereadable` output is path-shaped for touched files, so this
	// filter is intentionally permissive.
	if (!trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('.')) return undefined;
	return trimmed;
}

function parseAnnotateOutput(stdout: string): BlameLine[] {
	// Expected format (see getBlame): {line}\u001f{changeset}\u001f{owner}\u001f{date}\u001f{content}
	// Content may itself contain arbitrary characters but not \u001f, and lines are
	// separated by \r?\n. A source line that contains an embedded newline would be
	// split by cm into multiple output lines — treat any line that doesn't start
	// with "<number>\u001f" as a continuation of the previous blame entry.
	const SEP = '\u001f';
	const raw = stdout.split(/\r?\n/);
	const result: BlameLine[] = [];
	// Drop trailing blank lines (cm typically emits a final newline).
	while (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
	for (const line of raw) {
		if (!line && result.length === 0) continue;
		const parts = line.split(SEP);
		if (parts.length >= 5 && /^\d+$/.test(parts[0])) {
			result.push({
				lineNumber: parseInt(parts[0], 10),
				changesetId: parseInt(parts[1], 10) || 0,
				author: parts[2],
				date: parts[3],
				content: parts.slice(4).join(SEP),
				revisionId: 0,
			});
		} else if (result.length > 0) {
			// Continuation of previous line's content (embedded newline).
			result[result.length - 1].content += '\n' + line;
		}
	}
	return result;
}
