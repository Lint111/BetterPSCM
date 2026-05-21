/**
 * Minimal glob matcher for path-protection checks.
 *
 * We don't pull `minimatch` because the use case is narrow and the rules
 * are simple enough to express in ~50 lines. Supported syntax:
 *
 *   - `*`     — matches any sequence of non-`/` characters in one segment.
 *   - `**`    — matches any number of segments (including zero) when used as a
 *               whole segment (e.g. `docs/**` , `**\/x.md`). Inside a segment
 *               it degrades to `*`.
 *   - `?`     — matches one non-`/` character.
 *   - `[abc]` — character class.
 *   - Anything else is matched literally.
 *
 * Matching is anchored (^…$), case-sensitive, and uses forward slashes.
 * Paths are normalized to forward-slash form before testing so Windows-style
 * inputs (`docs\foo.md`) work too.
 */

/** Compile a glob pattern to a RegExp. Throws on empty input. */
export function globToRegExp(pattern: string): RegExp {
	if (!pattern) {
		throw new Error('globToRegExp: empty pattern');
	}
	const segments = pattern.split('/');
	const reSegments: string[] = [];
	for (const segment of segments) {
		if (segment === '**') {
			reSegments.push('(?:.*)');
			continue;
		}
		reSegments.push(segmentToRegex(segment));
	}
	// Collapse `(?:.*)/(?:.*)` to a single any-depth matcher so `docs/**/x` matches
	// both `docs/x` and `docs/a/b/x`. We do that with a post-pass that replaces
	// the slash-bounded any-depth tokens with an alternation.
	let body = reSegments.join('/');
	// `/(?:.*)/` → `(?:/.*?)?/` so it can match zero-or-more nested segments
	body = body.replace(/\/\(\?:\.\*\)\//g, '(?:/.*?)?/');
	// Leading `(?:.*)/` → `(?:.*?/)?`
	body = body.replace(/^\(\?:\.\*\)\//g, '(?:.*?/)?');
	// Trailing `/(?:.*)` → `(?:/.*)?`
	body = body.replace(/\/\(\?:\.\*\)$/g, '(?:/.*)?');
	return new RegExp('^' + body + '$');
}

function segmentToRegex(segment: string): string {
	let out = '';
	let i = 0;
	while (i < segment.length) {
		const ch = segment[i];
		if (ch === '*') {
			out += '[^/]*';
		} else if (ch === '?') {
			out += '[^/]';
		} else if (ch === '[') {
			// Greedy match through to next `]`; otherwise treat literally.
			const close = segment.indexOf(']', i);
			if (close < 0) {
				out += escapeLiteral('[');
			} else {
				out += '[' + segment.substring(i + 1, close) + ']';
				i = close + 1;
				continue;
			}
		} else {
			out += escapeLiteral(ch);
		}
		i++;
	}
	return out;
}

function escapeLiteral(ch: string): string {
	if (/[.+^${}()|\\]/.test(ch)) return '\\' + ch;
	return ch;
}

/** Convenience — normalize a path to forward-slash form for matching. */
export function normalizeForGlob(path: string): string {
	// Strip leading slash so `docs/x.md` glob matches `/docs/x.md` server paths.
	const fwd = path.replace(/\\/g, '/');
	return fwd.startsWith('/') ? fwd.substring(1) : fwd;
}

/** Test a path against a list of glob patterns. Returns true on any match. */
export function matchesAnyGlob(path: string, patterns: string[]): boolean {
	if (patterns.length === 0) return false;
	const normalized = normalizeForGlob(path);
	for (const p of patterns) {
		try {
			if (globToRegExp(p).test(normalized)) return true;
		} catch {
			// Skip malformed patterns rather than abort the caller.
		}
	}
	return false;
}
