/**
 * Parser for `cm merge --machinereadable --fieldseparator="|" --endlineseparator="\n"`
 * output. Single source of truth for the merge-shape contract used by both
 * `checkMergeAllowed` (preview) and `executeMerge` (execute).
 *
 * Background — what this fixes:
 *   - F1 (BLOCKER): the v0.4.x CLI backend passed a fictional `--preview`
 *     flag and then grepped cm's USAGE banner for the substring "conflict",
 *     returning help-text fragments as a flat `conflicts: string[]`. This
 *     parser refuses to interpret help text as conflicts — when it sees the
 *     "Usage:" / "Unexpected option" markers it throws `MergeParseError`
 *     so the wrapper escalates a real failure instead of pretending to succeed.
 *   - F2 (BLOCKER): the v0.4.x execute path only inspected output for the
 *     word "conflict" when cm exited non-zero, so auto-resolved conflicts
 *     (cm exits 0, destination-bias resolution) silently dropped src-side
 *     changes. This parser surfaces EVERY `FILE_CONFLICT|...` line regardless
 *     of exit code and the wrapper cross-checks against preview to detect drops.
 *
 * Plastic's machine-readable line shapes (captured from real cm 11.0.16
 * output during the 2026-05-21 probe — see docs/plans/2026-05-21-mcp-merge-fixes.md
 * for the captured fixtures):
 *
 *   APPLY|<op>|<server-path>          (preview lines: ADD / CHANGED / DEL / MOVED)
 *   FILE_SRC|<path>|<base>|<src>|<dst>|<idx>      (preview: clean src-side change)
 *   FILE_CONFLICT|<path>|<base>|<src>|<dst>|<idx> (preview AND execute: conflict)
 *   DO_COPIED|<abs-path>              (execute: file copied from src)
 *   DO_CHANGED|<abs-path>             (execute: file modified by merge)
 *   DO_MERGE|<abs-path>               (execute: 3-way text merge applied)
 *   DO_DELETED|<abs-path>             (execute: file removed by merge)
 *   FSPROT|<path>|...                 (FS protection / dir reservation events)
 *
 * Each line ends with a literal `\n` token (from the `--endlineseparator=\n`
 * flag) AND a real newline character — we split on the real newline and
 * strip the literal `\n` suffix when present.
 *
 * Path normalization: APPLY lines use forward-slash server-relative paths
 * (e.g. `/Assets/foo.cs`). DO_* lines use absolute Windows-style paths
 * (e.g. `c:\Users\…\Assets\foo.cs`). We do NOT normalize these here — the
 * caller has workspace-root context and can convert as needed.
 */

import type {
	MergeReport,
	MergeResult,
	MergeConflictInfo,
	MergeConflictResolution,
} from './types';

/**
 * Error thrown when the parser detects a non-merge-output payload (e.g. cm's
 * usage banner from an unknown-option failure). Carries the raw stderr/stdout
 * for the caller to surface verbatim — never substituted into the response shape.
 */
export class MergeParseError extends Error {
	readonly rawOutput: string;
	constructor(message: string, rawOutput: string) {
		super(message);
		this.name = 'MergeParseError';
		this.rawOutput = rawOutput;
	}
}

/**
 * Internal: a single parsed event. The parser produces these uniformly from
 * one pass over the output, then `parseMergePreview` / `parseMergeExecute`
 * shape them into the public types.
 */
interface ParsedEvent {
	kind:
		| 'apply'         // APPLY|<op>|<server-path>
		| 'fileSrc'       // FILE_SRC|<path>|<base>|<src>|<dst>|<idx>
		| 'fileConflict'  // FILE_CONFLICT|<path>|<base>|<src>|<dst>|<idx>
		| 'doCopied'      // DO_COPIED|<abs-path>          — workspace-merge: file copied
		| 'doChanged'     // DO_CHANGED|<abs-path>         — workspace-merge: file changed
		| 'doMerge'       // DO_MERGE|<abs-path>           — workspace-merge: 3-way text merge applied
		| 'doDeleted'     // DO_DELETED|<abs-path>         — workspace-merge: file deleted
		| 'changeset'     // CHANGESET|cs:N@<branch>@<repo> — merge-to: server-side commit result
		| 'fsProt'        // FSPROT|... (directory protection / reservation)
		| 'contributor'   // F17/D4: CONTRIB|<path>|<startLine>|<endLine>|<source>  (or HUNK / MERGE_HUNK)
		| 'unknown';      // Recognized line shape but unrecognized verb
	fields: string[];
	raw: string;
}

/**
 * Verbs cm uses for per-hunk contributor reporting on --printcontributors.
 * Recognised defensively — cm has shipped multiple shapes across versions;
 * we accept any of these and let `parseContributorLine` decide if the
 * fields parse cleanly.
 */
const CONTRIBUTOR_VERBS = new Set([
	'CONTRIB',
	'CONTRIBUTOR',
	'HUNK',
	'MERGE_HUNK',
	'FILE_HUNK',
]);

const HELP_BANNER_MARKERS = [
	/^Usage:/m,
	/^Unexpected option /m,
	/^Merges a branch with another branch\./m,
];

/**
 * Split machine-readable cm merge output into lines and parse each one.
 * Throws `MergeParseError` when the output looks like a usage banner — that's
 * the F1 trap (treating help text as conflicts).
 */
export function tokenizeMergeOutput(stdout: string, stderr: string): ParsedEvent[] {
	const combined = (stdout || '') + (stderr ? '\n' + stderr : '');

	// F1 trap: a usage banner means cm rejected our argv. The wrapper must
	// never pretend a banner is a conflict list.
	if (HELP_BANNER_MARKERS.some((re) => re.test(combined))) {
		throw new MergeParseError(
			'cm rejected the merge invocation (received usage banner). Check the argv passed to cm merge.',
			combined,
		);
	}

	const events: ParsedEvent[] = [];
	const lines = stdout.split(/\r?\n/);
	for (const rawLine of lines) {
		// Strip the literal `\n` suffix Plastic appends with --endlineseparator=\n
		const line = rawLine.endsWith('\\n') ? rawLine.slice(0, -2) : rawLine;
		if (line.length === 0) continue;

		const fields = line.split('|');
		const verb = fields[0];

		switch (verb) {
			case 'APPLY':
				events.push({ kind: 'apply', fields, raw: line });
				break;
			case 'FILE_SRC':
				events.push({ kind: 'fileSrc', fields, raw: line });
				break;
			case 'FILE_CONFLICT':
				events.push({ kind: 'fileConflict', fields, raw: line });
				break;
			case 'DO_COPIED':
				events.push({ kind: 'doCopied', fields, raw: line });
				break;
			case 'DO_CHANGED':
				events.push({ kind: 'doChanged', fields, raw: line });
				break;
			case 'DO_MERGE':
				events.push({ kind: 'doMerge', fields, raw: line });
				break;
			case 'DO_DELETED':
				events.push({ kind: 'doDeleted', fields, raw: line });
				break;
			case 'CHANGESET':
				events.push({ kind: 'changeset', fields, raw: line });
				break;
			case 'FSPROT':
				events.push({ kind: 'fsProt', fields, raw: line });
				break;
			default:
				if (CONTRIBUTOR_VERBS.has(verb)) {
					events.push({ kind: 'contributor', fields, raw: line });
				} else {
					events.push({ kind: 'unknown', fields, raw: line });
				}
				break;
		}
	}
	return events;
}

/**
 * Parse a contributor event's fields into a (path, MergeHunk) pair. Returns
 * undefined when the fields don't match a shape we recognise — the caller
 * silently skips and the per-hunk surface degrades gracefully.
 *
 * Expected shapes (any of):
 *   CONTRIB|<path>|<startLine>|<endLine>|<source>
 *   HUNK|<path>|<startLine>|<endLine>|<source>
 *   MERGE_HUNK|<path>|<startLine>|<endLine>|<source>
 *
 * `<source>` is mapped tolerantly: any token containing "src" / "source"
 * → 'src', "dst" / "dest" → 'dst', "merge" / "3way" → 'merged', "base"
 * / "ancestor" → 'base'. Anything else stays 'unknown' with `rawSource`
 * populated for debugging.
 */
import type { MergeHunk as MergeHunkType } from './types';

export function parseContributorLine(fields: string[]): { path: string; hunk: MergeHunkType } | undefined {
	if (fields.length < 4) return undefined;
	const path = fields[1]?.trim();
	if (!path) return undefined;
	const startRaw = fields[2]?.trim();
	const endRaw = fields[3]?.trim();
	const sourceRaw = fields[4]?.trim() ?? '';

	const lineStart = Number.parseInt(startRaw, 10);
	if (!Number.isFinite(lineStart) || lineStart <= 0) return undefined;
	let lineEnd = Number.parseInt(endRaw, 10);
	if (!Number.isFinite(lineEnd) || lineEnd <= 0) lineEnd = lineStart;

	const lower = sourceRaw.toLowerCase();
	let source: MergeHunkType['source'] = 'unknown';
	if (/(^|[^a-z])(src|source)([^a-z]|$)/.test(lower)) source = 'src';
	else if (/(dst|dest)/.test(lower)) source = 'dst';
	else if (/(merge|3way|threeway)/.test(lower)) source = 'merged';
	else if (/(base|ancestor)/.test(lower)) source = 'base';

	const hunk: MergeHunkType = source === 'unknown'
		? { lineStart, lineEnd, source, rawSource: sourceRaw }
		: { lineStart, lineEnd, source };
	return { path, hunk };
}

/** Map the APPLY op token to our diff-type vocabulary. */
function classifyApplyOp(op: string): 'added' | 'changed' | 'deleted' | 'moved' {
	switch (op?.toUpperCase()) {
		case 'ADD': return 'added';
		case 'CHANGED': return 'changed';
		case 'DEL':
		case 'DELETE':
		case 'DELETED': return 'deleted';
		case 'MOVED':
		case 'MOVE': return 'moved';
		default: return 'changed';
	}
}

/** Parse a FILE_CONFLICT / FILE_SRC line into structured form. */
function parseConflictFields(fields: string[], resolution: MergeConflictResolution): MergeConflictInfo {
	// Format: VERB|path|base|src|dst|idx   (6 fields)
	// Format: VERB|path|src|dst|idx        (5 fields — when no ancestor)
	const path = fields[1] ?? '';
	let baseRevSpec: string | undefined;
	let srcRevSpec = '';
	let dstRevSpec = '';
	let conflictIndex = 0;

	if (fields.length >= 6) {
		baseRevSpec = fields[2] ? `cs:${fields[2]}` : undefined;
		srcRevSpec = `cs:${fields[3] ?? ''}`;
		dstRevSpec = `cs:${fields[4] ?? ''}`;
		conflictIndex = parseInt(fields[5] ?? '0', 10) || 0;
	} else if (fields.length >= 5) {
		srcRevSpec = `cs:${fields[2] ?? ''}`;
		dstRevSpec = `cs:${fields[3] ?? ''}`;
		conflictIndex = parseInt(fields[4] ?? '0', 10) || 0;
	}

	return {
		path,
		conflictIndex,
		srcRevSpec,
		dstRevSpec,
		baseRevSpec,
		resolution,
	};
}

/**
 * Parse the output of a preview-mode merge invocation
 * (`cm merge <src> --to=<dst> --machinereadable`, NO `--merge`).
 *
 * Preview never resolves conflicts, so every `FILE_CONFLICT` becomes
 * `resolution: 'unresolved'`.
 */
export function parseMergePreview(
	stdout: string,
	stderr: string,
	exitCode: number,
): MergeReport {
	const events = tokenizeMergeOutput(stdout, stderr);

	const conflicts: MergeConflictInfo[] = [];
	const sourceOnlyChanges: { path: string; type: 'added' | 'changed' | 'deleted' | 'moved' }[] = [];
	const directoryOps: string[] = [];

	for (const ev of events) {
		switch (ev.kind) {
			case 'fileConflict':
				conflicts.push(parseConflictFields(ev.fields, 'unresolved'));
				break;
			case 'fileSrc': {
				// Treat as a source-only change. Plastic doesn't tag the op for
				// FILE_SRC, so default to 'changed' — callers that need more
				// precision can cross-reference APPLY lines for the same path.
				const path = ev.fields[1] ?? '';
				if (path) sourceOnlyChanges.push({ path, type: 'changed' });
				break;
			}
			case 'apply': {
				const op = ev.fields[1] ?? '';
				const path = ev.fields[2] ?? '';
				if (!path) break;
				const isDirEntry = path.endsWith('/') || !path.includes('.');
				const entry = { path, type: classifyApplyOp(op) };
				if (isDirEntry && (op.toUpperCase() === 'ADD' || op.toUpperCase() === 'DELETE' || op.toUpperCase() === 'DEL')) {
					directoryOps.push(`${op} ${path}`);
				} else {
					sourceOnlyChanges.push(entry);
				}
				break;
			}
			case 'fsProt':
				directoryOps.push(ev.raw);
				break;
			// In preview mode DO_* lines should not appear; ignore them silently
			// rather than treating as parse errors — Plastic may emit unexpected
			// shapes on cross-version drift.
			default:
				break;
		}
	}

	// Preview "fails" (can't merge) when conflicts exist. cm itself exits 0
	// for preview even with conflicts, so don't gate on exitCode.
	return {
		canMerge: conflicts.length === 0,
		conflicts,
		sourceOnlyChanges,
		directoryOps,
		changesetsToMerge: sourceOnlyChanges.length,
		message: exitCode !== 0 && conflicts.length === 0 ? extractErrorMessage(stdout, stderr) : undefined,
	};
}

/**
 * Parse the output of an executed merge invocation
 * (`cm merge <src> --to=<dst> --merge --machinereadable --automaticresolution=...`).
 *
 * `strategy` is the auto-resolution strategy we PASSED to cm, used to map
 * FILE_CONFLICT lines that were paired with a DO_* event to the right
 * resolution token.
 */
export function parseMergeExecute(
	stdout: string,
	stderr: string,
	exitCode: number,
	strategy: 'keepSource' | 'keepDestination' | 'threeWayAuto' | 'manual',
): MergeResult {
	const events = tokenizeMergeOutput(stdout, stderr);

	const conflictsByPath = new Map<string, MergeConflictInfo>();
	const mergedPathsSet = new Set<string>();
	const hunksByPath = new Map<string, MergeHunkType[]>();
	let changesetIdFromEvent: number | undefined;

	// First pass — collect every FILE_CONFLICT, DO_*, and CHANGESET event.
	// Plastic emits two output shapes depending on workspace-merge vs merge-to:
	//   - Workspace-merge (no --to): APPLY, FILE_CONFLICT, DO_* events; cm
	//     does NOT auto-commit (workspace is left checked-out).
	//   - merge-to (--to=<branch>): FILE_CONFLICT, then CHANGESET line; cm
	//     commits server-side and emits NO DO_* events. mergedPaths in this
	//     mode is populated from FILE_CONFLICT (those files were touched too).
	for (const ev of events) {
		switch (ev.kind) {
			case 'fileConflict': {
				const info = parseConflictFields(ev.fields, 'unresolved');
				conflictsByPath.set(info.path, info);
				// FILE_CONFLICT files ARE touched by the merge (they go into
				// auto-resolution per the strategy). Surface them in mergedPaths
				// so the caller has the complete touched-file list regardless
				// of which merge mode cm used (F2 regression guard).
				mergedPathsSet.add(info.path);
				break;
			}
			case 'doCopied':
			case 'doChanged':
			case 'doMerge':
			case 'doDeleted': {
				const absPath = ev.fields[1] ?? '';
				if (absPath) {
					mergedPathsSet.add(absPath);
				}
				break;
			}
			case 'apply': {
				const path = ev.fields[2] ?? '';
				if (path) mergedPathsSet.add(path);
				break;
			}
			case 'changeset': {
				// CHANGESET|cs:N@<branch>@<repo> (mount:...) — merge-to result.
				const text = ev.fields[1] ?? '';
				const m = text.match(/cs:(\d+)/);
				if (m) changesetIdFromEvent = parseInt(m[1], 10);
				break;
			}
			case 'contributor': {
				// F17 (D4, 0.7.0): cm --printcontributors emits per-hunk
				// resolution decisions. Bucket by path so callers can
				// inspect line-level decisions post-merge.
				const parsed = parseContributorLine(ev.fields);
				if (parsed) {
					const list = hunksByPath.get(parsed.path) ?? [];
					list.push(parsed.hunk);
					hunksByPath.set(parsed.path, list);
				}
				break;
			}
			default:
				break;
		}
	}

	// Second pass — assign a resolution to each FILE_CONFLICT.
	//
	// Two modes:
	//   - merge-to mode (CHANGESET event present): cm auto-resolved server-side
	//     per the strategy and committed. There are no DO_* events to pair
	//     with, so resolution comes directly from the strategy.
	//   - workspace-merge mode: DO_* events follow each FILE_CONFLICT. The
	//     event type tells us how cm resolved it (DO_MERGE=3-way, DO_COPIED=
	//     wholesale-from-source, etc.).
	const isMergeToMode = changesetIdFromEvent !== undefined;
	for (const conflict of conflictsByPath.values()) {
		if (isMergeToMode) {
			// Server-side merge auto-applied the strategy. Map directly.
			switch (strategy) {
				case 'keepSource':       conflict.resolution = 'source'; break;
				case 'keepDestination':  conflict.resolution = 'destination'; break;
				case 'threeWayAuto':     conflict.resolution = 'threeWay'; break;
				case 'manual':           conflict.resolution = 'manual'; break;
			}
			continue;
		}
		const matchedDo = findMatchingDoEvent(events, conflict.path);
		if (!matchedDo) {
			// Workspace-merge mode but no DO_* event for this conflict — it
			// remains unresolved. In 'manual' strategy this is expected; in
			// other strategies it indicates the auto-resolution didn't apply.
			conflict.resolution = 'unresolved';
			continue;
		}
		switch (matchedDo.kind) {
			case 'doMerge':
				conflict.resolution = strategy === 'manual' ? 'manual' : 'threeWay';
				break;
			case 'doCopied':
				conflict.resolution = strategy === 'keepSource' ? 'source' :
					strategy === 'keepDestination' ? 'destination' :
					'source';  // best-guess for threeWayAuto when cm took src wholesale
				break;
			default:
				conflict.resolution = strategy === 'manual' ? 'manual' : 'threeWay';
				break;
		}
	}

	const conflicts: MergeConflictInfo[] = [];
	const autoResolved: MergeConflictInfo[] = [];
	for (const c of conflictsByPath.values()) {
		if (c.resolution === 'unresolved') {
			conflicts.push(c);
		} else {
			autoResolved.push(c);
		}
	}

	const changesetId = changesetIdFromEvent ?? extractCreatedChangesetId(stdout) ?? 0;

	if (exitCode !== 0 && conflicts.length === 0 && autoResolved.length === 0 && mergedPathsSet.size === 0) {
		// Nothing meaningful parsed and cm exited non-zero — surface a real error.
		throw new MergeParseError(
			`cm merge failed (exit ${exitCode}) with no parseable output. ${extractErrorMessage(stdout, stderr) ?? ''}`.trim(),
			(stdout || '') + (stderr ? '\n' + stderr : ''),
		);
	}

	const result: MergeResult = {
		changesetId,
		conflicts,
		autoResolved,
		mergedPaths: Array.from(mergedPathsSet),
	};
	if (hunksByPath.size > 0) {
		const out: Record<string, MergeHunkType[]> = {};
		for (const [path, hunks] of hunksByPath) out[path] = hunks;
		result.mergeHunksByPath = out;
	}
	return result;
}

/**
 * Walk events in order and return the first DO_* event whose absolute path
 * ends with the conflict's server-relative path (case-insensitive).
 * Returns undefined when no match exists.
 */
function findMatchingDoEvent(events: ParsedEvent[], serverPath: string): ParsedEvent | undefined {
	const normalized = serverPath.toLowerCase().replace(/\\/g, '/');
	const tail = normalized.startsWith('/') ? normalized.slice(1) : normalized;
	for (const ev of events) {
		if (ev.kind !== 'doCopied' && ev.kind !== 'doChanged' && ev.kind !== 'doMerge' && ev.kind !== 'doDeleted') continue;
		const absPath = (ev.fields[1] ?? '').toLowerCase().replace(/\\/g, '/');
		if (absPath.endsWith(tail)) {
			return ev;
		}
	}
	return undefined;
}

/** Try to extract `cs:N` from a cm merge stdout that looks like the success line. */
function extractCreatedChangesetId(stdout: string): number | undefined {
	const m = stdout.match(/(?:cs:|changeset\s+)(\d+)/i);
	return m ? parseInt(m[1], 10) : undefined;
}

/** Pull the first non-empty diagnostic line from stdout/stderr for `message`. */
function extractErrorMessage(stdout: string, stderr: string): string | undefined {
	const candidates = [stderr, stdout]
		.filter(Boolean)
		.flatMap((s) => s.split(/\r?\n/))
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	return candidates[0];
}
