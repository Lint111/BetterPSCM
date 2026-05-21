#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook for Bash tool invocations.
 *
 * Detects `cm` / `cm.exe` shell-outs that would stall the session by opening
 * a GUI window or breaking downstream parsers, and blocks them with a clear
 * suggestion so the agent can re-issue a headless-safe form.
 *
 * Why we block instead of rewriting:
 *   Claude Code's PreToolUse hook protocol does not (currently) include a
 *   stable mechanism to silently substitute tool input. We can allow or
 *   deny. A deny with an explicit "here's the safe form" reason is the
 *   most reliable way to fix agent behavior across CC versions, and it
 *   has the side benefit of teaching the agent rather than masking the bug.
 *
 * Why permissive mode:
 *   The same `guardCmArgs` function powers Layer A (in-wrapper, strict).
 *   Layer B runs in permissive mode because we don't own the agent's intent
 *   — unknown verbs and edge cases pass through with a log line rather than
 *   a block. Footgun patterns we KNOW about (diff without --format, merge
 *   without --machinereadable, gui subcommands) are still blocked.
 *
 * Install via `node scripts/install-hook.js` (per-user default) or
 * `node scripts/install-hook.js --project <path>` for per-workspace scoping.
 */

'use strict';

const path = require('path');
const { findCmInvocations, shellQuote } = require('./shellParse');

// The compiled guard lives at dist/cmGuard.js after `npm run build:ext`.
// Required lazily so the installer can run before a build.
function loadGuard() {
	const guardPath = path.join(__dirname, '..', 'dist', 'cmGuard.js');
	try {
		return require(guardPath);
	} catch (err) {
		// Pre-build state — pass through silently rather than crashing
		// every Bash call. The README install steps cover the build dependency.
		return null;
	}
}

/** Read all of stdin into a string. */
function readStdin() {
	return new Promise((resolve, reject) => {
		const chunks = [];
		process.stdin.on('data', (chunk) => chunks.push(chunk));
		process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		process.stdin.on('error', reject);
		// If stdin is a TTY (debugging by hand), don't hang.
		if (process.stdin.isTTY) {
			resolve('');
		}
	});
}

/**
 * Decide what to do with a single Bash command string. Returns one of:
 *   - { decision: 'pass' }                      → no action, allow the call
 *   - { decision: 'deny', reason, rewritten }   → block with explanation
 */
function evaluateCommand(command, guard) {
	if (!guard) {
		return { decision: 'pass', why: 'guard module not built' };
	}

	let parsed;
	try {
		parsed = findCmInvocations(command);
	} catch (err) {
		// Parser failure — fail-open. Don't block on our own bug.
		return { decision: 'pass', why: 'shellParse error: ' + err.message };
	}

	if (parsed.segments.length === 0) {
		return { decision: 'pass', why: 'no cm invocation' };
	}

	// Run each segment through the guard in permissive mode. Collect any
	// rejects or rewrites — the first issue wins (we surface one clear
	// problem at a time to keep the message focused).
	for (const segment of parsed.segments) {
		const decision = guard.guardCmArgs(segment.args, 'permissive');

		if (decision.action === 'reject') {
			return {
				decision: 'deny',
				reason: formatRejectReason(command, segment, decision),
			};
		}

		if (decision.action === 'rewrite') {
			const rewrittenCommand = buildRewrittenCommand(command, segment, decision.args);
			return {
				decision: 'deny',
				reason: formatRewriteReason(command, segment, decision, rewrittenCommand),
				rewritten: rewrittenCommand,
			};
		}
	}

	return { decision: 'pass' };
}

function formatRejectReason(originalCommand, segment, decision) {
	const lines = [
		`The cm command "${segment.cmTokenText} ${segment.args.join(' ')}" would stall the session.`,
		'',
		`Reason: ${decision.reason ?? 'rejected by headless-safety guard'}`,
	];
	if (decision.suggestion) {
		lines.push('');
		lines.push(`Suggested alternative: ${decision.suggestion}`);
	}
	return lines.join('\n');
}

function formatRewriteReason(originalCommand, segment, decision, rewrittenCommand) {
	const added = decision.addedFlags?.length ? `add ${decision.addedFlags.join(' ')}` : '';
	const stripped = decision.strippedFlags?.length ? `remove ${decision.strippedFlags.join(' ')}` : '';
	const changes = [added, stripped].filter(Boolean).join('; ');

	const lines = [
		`The cm command would stall the session — needs to be headless-safe.`,
		'',
		`What to change: ${changes || 'see reason below'}`,
		`Reason: ${decision.reason ?? ''}`,
		'',
		`Safe form of the same command:`,
		`  ${rewrittenCommand}`,
	];
	if (decision.suggestion) {
		lines.push('');
		lines.push(`Better still: ${decision.suggestion}`);
	}
	return lines.join('\n');
}

/**
 * Splice new args into the original command at the segment's character range.
 * Preserves env prefixes, pipes, redirects, and anything outside the cm
 * invocation.
 */
function buildRewrittenCommand(originalCommand, segment, newArgs) {
	const before = originalCommand.slice(0, segment.argsStart);
	const after = originalCommand.slice(segment.argsEnd);
	const formatted = newArgs.map(shellQuote).join(' ');
	let middle = formatted;
	// When the original had no args, the splice point is right after the cm
	// token. Insert a leading space so we don't fuse with `cm.exe`.
	if (segment.argsStart === segment.cmTokenEnd && middle.length > 0) {
		middle = ' ' + middle;
	}
	return before + middle + after;
}

/**
 * Emit a Claude Code PreToolUse hook decision and exit.
 * Pass: exit 0 silent. Deny: exit 0 with JSON on stdout.
 */
function emitAndExit(verdict) {
	if (verdict.decision === 'pass') {
		process.exit(0);
		return;
	}

	// Claude Code PreToolUse hook output schema. Documented at:
	// https://docs.anthropic.com/en/docs/claude-code/hooks
	const out = {
		hookSpecificOutput: {
			hookEventName: 'PreToolUse',
			permissionDecision: 'deny',
			permissionDecisionReason: verdict.reason,
		},
	};
	process.stdout.write(JSON.stringify(out));
	process.exit(0);
}

async function main() {
	const raw = await readStdin();
	if (!raw.trim()) {
		// No envelope — probably an interactive debug invocation. Exit clean.
		process.exit(0);
	}

	let envelope;
	try {
		envelope = JSON.parse(raw);
	} catch {
		// Malformed envelope — fail open so we don't break Claude Code on bad input.
		process.exit(0);
	}

	if (envelope?.tool_name !== 'Bash') {
		process.exit(0);
	}

	const command = envelope?.tool_input?.command;
	if (typeof command !== 'string' || command.length === 0) {
		process.exit(0);
	}

	const guard = loadGuard();
	const verdict = evaluateCommand(command, guard);
	emitAndExit(verdict);
}

// Export for tests (require()'d without running main when imported).
module.exports = {
	evaluateCommand,
	buildRewrittenCommand,
	formatRejectReason,
	formatRewriteReason,
};

if (require.main === module) {
	main().catch((err) => {
		process.stderr.write(`cmGuardHook error: ${err.message}\n`);
		process.exit(0);  // fail open
	});
}
