/**
 * Minimal POSIX-ish shell command tokenizer for the cmGuard PreToolUse hook.
 *
 * Scope: just enough parsing to locate `cm` / `cm.exe` invocations inside a
 * Bash command string and extract their argv with original character offsets.
 * NOT a full shell parser — we don't evaluate substitutions, glob expansions,
 * or command lists; we just identify where commands start (after `|`, `&&`,
 * `||`, `;`, `\n`, `(`) and walk the tokens for that command.
 *
 * Robust to:
 *   - Single, double, and ANSI-C ($'...') quoted strings
 *   - Escape sequences (`\\`, `\"`, `\$`, etc.) outside single quotes
 *   - Env-var prefixes (`KEY=value cm ...`)
 *   - Pipes / `&&` / `||` / `;` / newline command separators
 *   - Backticks and `$(...)` substitutions (treated as opaque atoms — we don't
 *     recurse into them, so a `cm` invocation INSIDE a subshell substitution
 *     is intentionally NOT matched. This is a known limitation; agents rarely
 *     invoke cm via subshell substitution.)
 *
 * Output: a list of CmSegment objects describing each cm invocation, with
 * enough information to splice the original string and substitute new args.
 */

'use strict';

const CM_BINARY_RE = /(^|[\\/])cm(\.exe)?$/i;

/** Tokenize a shell command into tokens with original character ranges. */
function tokenize(cmd) {
	const tokens = [];
	let i = 0;
	const n = cmd.length;

	while (i < n) {
		// Skip horizontal whitespace
		while (i < n && (cmd[i] === ' ' || cmd[i] === '\t')) i++;
		if (i >= n) break;

		const ch = cmd[i];

		// Newline as separator token (preserved so caller can detect command boundaries)
		if (ch === '\n') {
			tokens.push({ kind: 'sep', text: '\n', start: i, end: i + 1 });
			i++;
			continue;
		}

		// Multi-char operators
		if (ch === '&' && cmd[i + 1] === '&') {
			tokens.push({ kind: 'sep', text: '&&', start: i, end: i + 2 });
			i += 2;
			continue;
		}
		if (ch === '|' && cmd[i + 1] === '|') {
			tokens.push({ kind: 'sep', text: '||', start: i, end: i + 2 });
			i += 2;
			continue;
		}
		if (ch === '|') {
			tokens.push({ kind: 'sep', text: '|', start: i, end: i + 1 });
			i++;
			continue;
		}
		if (ch === ';') {
			tokens.push({ kind: 'sep', text: ';', start: i, end: i + 1 });
			i++;
			continue;
		}
		if (ch === '&') {
			// Background operator. Treat as separator for our purposes.
			tokens.push({ kind: 'sep', text: '&', start: i, end: i + 1 });
			i++;
			continue;
		}
		if (ch === '(') {
			tokens.push({ kind: 'sep', text: '(', start: i, end: i + 1 });
			i++;
			continue;
		}
		if (ch === ')') {
			tokens.push({ kind: 'sep', text: ')', start: i, end: i + 1 });
			i++;
			continue;
		}

		// Word — accumulate until next unquoted whitespace or separator.
		const start = i;
		let value = '';
		let containsQuote = false;
		while (i < n) {
			const c = cmd[i];
			if (c === ' ' || c === '\t' || c === '\n' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')') {
				break;
			}
			if (c === '\\' && i + 1 < n) {
				// Escape — copy the next char literally
				value += cmd[i + 1];
				i += 2;
				continue;
			}
			if (c === "'") {
				// Single-quoted: literal until the next single quote, no escapes
				containsQuote = true;
				i++;
				while (i < n && cmd[i] !== "'") {
					value += cmd[i];
					i++;
				}
				if (i < n) i++;  // consume closing quote
				continue;
			}
			if (c === '"') {
				// Double-quoted: literal except backslash-escapes
				containsQuote = true;
				i++;
				while (i < n && cmd[i] !== '"') {
					if (cmd[i] === '\\' && i + 1 < n) {
						value += cmd[i + 1];
						i += 2;
						continue;
					}
					value += cmd[i];
					i++;
				}
				if (i < n) i++;  // consume closing quote
				continue;
			}
			if (c === '$' && cmd[i + 1] === '(') {
				// $(...) substitution — treat opaquely. Find the matching ).
				let depth = 1;
				value += '$(';
				i += 2;
				while (i < n && depth > 0) {
					if (cmd[i] === '(') depth++;
					else if (cmd[i] === ')') depth--;
					if (depth > 0) value += cmd[i];
					i++;
				}
				value += ')';
				continue;
			}
			if (c === '`') {
				// `...` substitution — treat opaquely.
				value += '`';
				i++;
				while (i < n && cmd[i] !== '`') {
					if (cmd[i] === '\\' && i + 1 < n) {
						value += cmd[i + 1];
						i += 2;
						continue;
					}
					value += cmd[i];
					i++;
				}
				value += '`';
				if (i < n) i++;
				continue;
			}
			value += c;
			i++;
		}
		tokens.push({ kind: 'word', text: value, raw: cmd.slice(start, i), start, end: i, containsQuote });
	}

	return tokens;
}

/** True for tokens that separate one command from the next. */
function isCommandSeparator(token) {
	if (!token || token.kind !== 'sep') return false;
	return token.text === ';' || token.text === '|' || token.text === '||' ||
	       token.text === '&&' || token.text === '\n' || token.text === '(' ||
	       token.text === ')' || token.text === '&';
}

/** True if a word is a `KEY=value` env-var prefix. */
function isEnvAssignment(token) {
	if (token.kind !== 'word') return false;
	if (token.containsQuote) return false;  // KEY="value" has quotes — still valid, but we're conservative
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token.text);
}

/**
 * Locate every `cm` / `cm.exe` invocation in the tokenized command.
 *
 * Returns segments with:
 *   - cmTokenIndex: index in `tokens` where the cm binary token lives.
 *   - argTokenIndices: indices of the args (every word until the next sep).
 *   - args: unquoted argument values (the actual argv passed to cm).
 *   - cmTokenStart / cmTokenEnd: char offsets of the cm token in the original.
 *   - argsStart / argsEnd: char offsets of the arg range (for splicing).
 *                          argsStart === argsEnd when there are no args.
 */
function findCmInvocations(cmd) {
	const tokens = tokenize(cmd);
	const segments = [];

	let atCommandStart = true;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];

		if (isCommandSeparator(t)) {
			atCommandStart = true;
			continue;
		}

		if (!atCommandStart) {
			continue;
		}

		// We're at a command-start position. Skip env-var prefixes.
		let j = i;
		while (j < tokens.length && tokens[j].kind === 'word' && isEnvAssignment(tokens[j])) {
			j++;
		}
		if (j >= tokens.length || tokens[j].kind !== 'word') {
			// Empty command (e.g. trailing separator) — skip.
			atCommandStart = false;
			continue;
		}

		const cmTok = tokens[j];
		// Match `cm`, `cm.exe`, or any path ending in `/cm`, `/cm.exe`, `\cm`, `\cm.exe`.
		const isCm = cmTok.text === 'cm' || cmTok.text === 'cm.exe' || CM_BINARY_RE.test(cmTok.text);
		if (!isCm) {
			atCommandStart = false;
			i = j;  // jump ahead so we don't re-process env-prefix tokens
			continue;
		}

		// Collect arg tokens until the next separator.
		const argTokens = [];
		let k = j + 1;
		while (k < tokens.length && !isCommandSeparator(tokens[k])) {
			argTokens.push(tokens[k]);
			k++;
		}

		const argsStart = argTokens.length > 0 ? argTokens[0].start : cmTok.end;
		const argsEnd = argTokens.length > 0 ? argTokens[argTokens.length - 1].end : cmTok.end;

		segments.push({
			cmTokenIndex: j,
			argTokenIndices: argTokens.map((_, idx) => j + 1 + idx),
			args: argTokens.map(t => t.text),
			cmTokenStart: cmTok.start,
			cmTokenEnd: cmTok.end,
			cmTokenText: cmTok.text,
			argsStart,
			argsEnd,
		});

		// Skip past the args we just consumed.
		i = k - 1;
		atCommandStart = false;
	}

	return { tokens, segments };
}

/**
 * Quote `arg` for safe inclusion in a shell command line. Used when we splice
 * guard-rewritten args back into the original command string.
 *
 * Rules:
 *   - Empty string → ''
 *   - Contains only safe chars (alnum, `_-./=:`) → bare
 *   - Otherwise → wrap in single quotes, with embedded single quotes escaped
 *     as '\''
 */
function shellQuote(arg) {
	if (arg === '') return "''";
	if (/^[A-Za-z0-9_\-.\/=:,@]+$/.test(arg)) return arg;
	return "'" + arg.replace(/'/g, "'\\''") + "'";
}

/**
 * Replace the args of one cm segment in the original command string.
 * Preserves everything outside the segment (env prefixes, pipes, other
 * commands, surrounding whitespace).
 */
function replaceSegmentArgs(cmd, segment, newArgs) {
	const before = cmd.slice(0, segment.argsStart);
	const after = cmd.slice(segment.argsEnd);
	const formatted = newArgs.map(shellQuote).join(' ');
	// If there are new args, separate them from the cm token with a single space.
	// When the original argsStart === cmTokenEnd (no args present), prepend a space.
	let middle = formatted;
	if (segment.argsStart === segment.cmTokenEnd && middle.length > 0) {
		middle = ' ' + middle;
	}
	return before + middle + after;
}

module.exports = {
	tokenize,
	isCommandSeparator,
	isEnvAssignment,
	findCmInvocations,
	shellQuote,
	replaceSegmentArgs,
	CM_BINARY_RE,
};
