/**
 * Headless safety guard for `cm` / `cm.exe` invocations.
 *
 * Plastic SCM's CLI has several footguns that silently spawn GUI windows or
 * stall waiting for interactive input. The most common offender is
 * `cm diff <path>` (working-copy form) which opens the configured diff tool,
 * but `cm merge` without `--machinereadable` and `cm find` without `--nototal`
 * also break downstream parsers. This module enforces a single rules table
 * that converts known-unsafe arg patterns into headless-safe equivalents.
 *
 * The same rules feed two consumers:
 *   - Layer A (in-wrapper): `src/core/cmCli.ts` calls `guardCmArgs` before
 *     every spawn. Runs in strict mode — unknown footgun-like patterns are
 *     rejected so we don't ship a stall to production.
 *   - Layer B (Bash hook): `scripts/cmGuardHook.js` calls the same function
 *     after compiling to `dist/cmGuard.js`. Runs in permissive mode — agents
 *     may have legitimate edge cases we haven't catalogued, so unknown
 *     patterns pass through with a log line instead of a block.
 *
 * Pure logic, no I/O, no side effects. Safe to call from any context.
 */

export type GuardAction = 'pass' | 'rewrite' | 'reject';
export type GuardPolicy = 'strict' | 'permissive';

export interface GuardDecision {
	action: GuardAction;
	/** Final args to execute. Same as input when action='pass'. Empty when action='reject'. */
	args: string[];
	/** Human-readable explanation. Always populated for rewrite/reject; optional for pass. */
	reason?: string;
	/** Flag tokens injected by the guard, for logging. */
	addedFlags?: string[];
	/** Flag tokens removed by the guard, for logging. */
	strippedFlags?: string[];
	/** When non-empty, suggests a safer alternative caller could use instead. */
	suggestion?: string;
}

/**
 * Plastic revspec prefixes — any arg starting with one of these is treated as
 * a revision specifier rather than a workspace path. Used to distinguish
 * `cm diff <path>` (GUI footgun) from `cm diff cs:100 cs:101` (headless-safe).
 */
const REVSPEC_PREFIXES = ['cs:', 'revid:', 'serverpath:', 'br:', 'lb:', 'wk:', 'sh:', 'mark:'];

function isRevspec(arg: string): boolean {
	return REVSPEC_PREFIXES.some(p => arg.startsWith(p));
}

function isFlag(arg: string): boolean {
	return arg.startsWith('-');
}

function hasFlag(args: string[], ...names: string[]): boolean {
	return args.some(a => names.some(n => a === n || a.startsWith(n + '=')));
}

/**
 * Find the subcommand verb in a cm argv. Skips global options that may appear
 * before the verb (cm itself doesn't have many, but we stay defensive).
 * Returns the verb lowercased and the index of the first arg after it, or
 * undefined when there is no positional verb.
 */
function findVerb(args: string[]): { verb: string; verbIndex: number } | undefined {
	for (let i = 0; i < args.length; i++) {
		if (!isFlag(args[i])) {
			return { verb: args[i].toLowerCase(), verbIndex: i };
		}
	}
	return undefined;
}

/**
 * Subcommands that always open a GUI with no headless equivalent.
 * The guard rejects these unconditionally.
 */
const GUI_ONLY_VERBS = new Set([
	'gui',
	'wkgui',
	'branchexplorer',
	'showmergetool',
	'wk',  // `cm wk` alone opens GUI on some Plastic versions; `cm workspace` is the verb to use
]);

/**
 * Subcommands whose default behavior is fine but which we want to enforce
 * machine-readable output on for downstream parsers.
 */
const STATUS_LIKE_VERBS = new Set(['status', 'st']);
const FIND_LIKE_VERBS = new Set(['find', 'fnd']);

/**
 * Main entrypoint. Examines `args` (the full argv passed to `cm.exe`,
 * NOT including the binary name itself) and returns a decision.
 *
 * Policy controls fall-through on unmatched-but-suspicious patterns:
 *   - 'strict' rejects when in doubt (Layer A: we wrote the call site, fix the bug).
 *   - 'permissive' passes when in doubt with a `reason` hint (Layer B: don't break the agent).
 */
export function guardCmArgs(args: string[], policy: GuardPolicy = 'strict'): GuardDecision {
	if (args.length === 0) {
		return { action: 'pass', args };
	}

	const verbInfo = findVerb(args);
	if (!verbInfo) {
		return { action: 'pass', args, reason: 'no positional verb' };
	}
	const { verb, verbIndex } = verbInfo;

	// 1) Always-reject GUI verbs.
	if (GUI_ONLY_VERBS.has(verb)) {
		return {
			action: 'reject',
			args: [],
			reason: `cm subcommand "${verb}" has no headless equivalent — it always opens a GUI window and stalls the session.`,
			suggestion: suggestForGuiVerb(verb),
		};
	}

	// 2) diff — the canonical stall.
	if (verb === 'diff') {
		return guardDiff(args, verbIndex, policy);
	}

	// 3) merge — must be machine-readable for the wrapper's parser to work.
	if (verb === 'merge') {
		return guardMerge(args, policy);
	}

	// 4) status / st — inject --machinereadable when no output format flag is set.
	if (STATUS_LIKE_VERBS.has(verb)) {
		return guardStatus(args);
	}

	// 5) find / fnd — inject --nototal so parsers don't choke on the summary line.
	if (FIND_LIKE_VERBS.has(verb)) {
		return guardFind(args);
	}

	// 6) history — same parser-friendliness story as find/status.
	if (verb === 'history' || verb === 'hist') {
		return guardHistory(args);
	}

	// Unknown verb: trusted unchanged. The guard is a safety net, not a sandbox.
	return { action: 'pass', args };
}

function suggestForGuiVerb(verb: string): string {
	switch (verb) {
		case 'showmergetool':
			return 'Use `bpscm_resolve_conflict` from the MCP wrapper (once C2 lands) to resolve conflicts headlessly.';
		case 'gui':
		case 'wkgui':
		case 'branchexplorer':
			return 'Use the BetterSCM VS Code extension UI, or query state via `bpscm_*` MCP tools.';
		default:
			return 'Use the equivalent `bpscm_*` MCP tool instead of shelling out to the GUI subcommand.';
	}
}

/**
 * `cm diff` is GUI-spawning when called with one or more workspace-path args
 * and no output-format flag. With revspecs (`cs:`, `revid:`, etc.) and/or
 * `--format=...` / `--xml`, it stays text-mode.
 */
function guardDiff(args: string[], verbIndex: number, policy: GuardPolicy): GuardDecision {
	const hasFormatFlag = hasFlag(args, '--format', '--xml');
	if (hasFormatFlag) {
		return { action: 'pass', args, reason: 'diff has explicit format flag' };
	}

	// Look at positional args after the verb to decide if all are revspecs.
	const positionals = args.slice(verbIndex + 1).filter(a => !isFlag(a));
	const allRevspecs = positionals.length > 0 && positionals.every(isRevspec);
	if (allRevspecs && positionals.length >= 2) {
		// cs:A cs:B — Plastic prints unified text by default. Headless-safe.
		return { action: 'pass', args, reason: 'diff between two revspecs is headless' };
	}

	// Single revspec or any non-revspec positional with no --format = GUI footgun.
	// We rewrite to inject `--format` so cm stays text-mode. If the caller's intent
	// was actually to open the GUI (they really, really wanted the diff tool), they
	// can `skipGuard: true` from the in-wrapper side or just not call cm via Claude.
	const insertAt = verbIndex + 1;
	const newArgs = [...args];
	newArgs.splice(insertAt, 0, '--format={path}|{status}');

	if (positionals.length === 0) {
		// `cm diff` with no positional at all — opens GUI showing all workspace
		// changes. Hard reject in strict, rewrite in permissive (a single arg is
		// fine to add even though the call shape is ambiguous).
		if (policy === 'strict') {
			return {
				action: 'reject',
				args: [],
				reason: 'cm diff with no positional arg opens the GUI showing all workspace changes.',
				suggestion: 'Use `bpscm_status` for a list of pending changes, or `bpscm_workcopy_diff` (C5) for per-file text diffs.',
			};
		}
	}

	return {
		action: 'rewrite',
		args: newArgs,
		addedFlags: ['--format={path}|{status}'],
		reason: 'cm diff without --format opens the GUI diff tool. Injected --format to keep output text.',
		suggestion: 'Use `bpscm_workcopy_diff` (when available) or pass `--format=...` / `--xml` explicitly.',
	};
}

/**
 * `cm merge` MUST be machine-readable for the wrapper's parser to work. We
 * also enforce explicit field/line separators so the parser is robust against
 * Plastic version drift.
 *
 * F2's BLOCKER was a `cm merge` invocation that omitted --machinereadable, so
 * the wrapper had to grep for "conflict" substrings in human-readable output —
 * which silently swallowed auto-resolved conflicts. This guard makes that
 * particular mistake impossible.
 */
function guardMerge(args: string[], _policy: GuardPolicy): GuardDecision {
	const added: string[] = [];
	const newArgs = [...args];

	if (!hasFlag(args, '--machinereadable')) {
		newArgs.push('--machinereadable');
		added.push('--machinereadable');
	}
	if (!hasFlag(args, '--fieldseparator')) {
		newArgs.push('--fieldseparator=|');
		added.push('--fieldseparator=|');
	}
	if (!hasFlag(args, '--endlineseparator')) {
		// Plastic interprets the literal backslash-n in this arg as a newline.
		newArgs.push('--endlineseparator=\\n');
		added.push('--endlineseparator=\\n');
	}
	// Always inject --nointeractiveresolution on merge. Without it, Plastic's
	// merge engine can launch the configured mergetool GUI on any conflict
	// the auto-resolution strategy can't decisively settle — even when
	// PLASTICSCM_MERGETOOL=none is set in the environment. With this flag,
	// cm reports the conflict and exits cleanly instead of stalling on a
	// modal dialog. F5 regression guard.
	if (!hasFlag(args, '--nointeractiveresolution')) {
		newArgs.push('--nointeractiveresolution');
		added.push('--nointeractiveresolution');
	}

	if (added.length === 0) {
		return { action: 'pass', args, reason: 'merge already has all headless flags' };
	}

	return {
		action: 'rewrite',
		args: newArgs,
		addedFlags: added,
		reason: `cm merge needs ${added.join(' + ')} for headless parsing.`,
	};
}

function guardStatus(args: string[]): GuardDecision {
	if (hasFlag(args, '--machinereadable', '--xml', '--short', '--compact')) {
		return { action: 'pass', args };
	}
	const newArgs = [...args, '--machinereadable'];
	return {
		action: 'rewrite',
		args: newArgs,
		addedFlags: ['--machinereadable'],
		reason: 'cm status without --machinereadable produces human-readable output that breaks parsers.',
	};
}

function guardFind(args: string[]): GuardDecision {
	if (hasFlag(args, '--nototal')) {
		return { action: 'pass', args };
	}
	const newArgs = [...args, '--nototal'];
	return {
		action: 'rewrite',
		args: newArgs,
		addedFlags: ['--nototal'],
		reason: 'cm find appends a "Total: N items" summary line by default; --nototal suppresses it.',
	};
}

function guardHistory(args: string[]): GuardDecision {
	// `cm history` is parser-friendly by default but will open the GUI history
	// viewer if invoked with no path. Reject the no-arg form, otherwise pass.
	const positionals = args.filter(a => !isFlag(a)).slice(1);
	if (positionals.length === 0) {
		return {
			action: 'reject',
			args: [],
			reason: 'cm history with no path opens the GUI history viewer.',
			suggestion: 'Provide a path or a revspec, or use `bpscm_file_history` from the MCP wrapper.',
		};
	}
	return { action: 'pass', args };
}

/**
 * Error class thrown by execCm when the guard rejects a call. Carries the
 * structured decision so callers can surface the suggestion in their own
 * error reporting if they want.
 */
export class CmGuardRejection extends Error {
	readonly decision: GuardDecision;
	constructor(decision: GuardDecision) {
		super(decision.reason ?? 'cm command rejected by headless guard');
		this.name = 'CmGuardRejection';
		this.decision = decision;
	}
}
