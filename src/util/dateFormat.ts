/**
 * Date formatting helpers for UI surfaces.
 *
 * P12 (0.5.3): the branch picker showed only the owner, while the branches
 * tree showed `${owner} · ${date}` in absolute form ("2026-04-12T10:14:32").
 * Branch freshness is what users actually care about when picking a branch,
 * so we standardise on a relative-date description ("2 days ago") backed by
 * the absolute date in the tooltip / detail.
 *
 * Pure logic. No I/O, no vscode dependency — safe to unit test.
 */

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30 * DAY_MS;   // approximate; good enough for UI text
const YEAR_MS = 365 * DAY_MS;   // approximate; good enough for UI text

/**
 * Format a date as a relative string ("just now", "5 minutes ago", "2 days ago").
 *
 * Accepts ISO8601 / RFC 2822 / anything `new Date(string)` can parse, plus
 * Date / number. Returns the input verbatim when it can't be parsed — better
 * than showing "Invalid Date" to the user, and the caller can still surface
 * it as a tooltip.
 *
 * Uses absolute granularity boundaries (60s, 60min, 24h, 7d, 30d, 365d) —
 * fine for branch listings where exact precision isn't worth the dependency
 * footprint of a real i18n library.
 */
export function formatRelativeDate(
	value: string | number | Date | undefined,
	now: Date = new Date(),
): string {
	if (value === undefined || value === null || value === '') return '';
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) {
		return typeof value === 'string' ? value : '';
	}

	const diffMs = now.getTime() - date.getTime();
	if (diffMs < 0) {
		// Future date — uncommon for branch lists (clock skew or test data).
		// Surface absolutely so the user notices something's off.
		return date.toISOString().split('T')[0];
	}
	if (diffMs < MINUTE_MS) return 'just now';
	if (diffMs < HOUR_MS) {
		const n = Math.floor(diffMs / MINUTE_MS);
		return `${n} minute${n === 1 ? '' : 's'} ago`;
	}
	if (diffMs < DAY_MS) {
		const n = Math.floor(diffMs / HOUR_MS);
		return `${n} hour${n === 1 ? '' : 's'} ago`;
	}
	if (diffMs < WEEK_MS) {
		const n = Math.floor(diffMs / DAY_MS);
		return `${n} day${n === 1 ? '' : 's'} ago`;
	}
	if (diffMs < MONTH_MS) {
		const n = Math.floor(diffMs / WEEK_MS);
		return `${n} week${n === 1 ? '' : 's'} ago`;
	}
	if (diffMs < YEAR_MS) {
		const n = Math.floor(diffMs / MONTH_MS);
		return `${n} month${n === 1 ? '' : 's'} ago`;
	}
	const n = Math.floor(diffMs / YEAR_MS);
	return `${n} year${n === 1 ? '' : 's'} ago`;
}
