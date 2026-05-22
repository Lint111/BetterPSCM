import { describe, it, expect } from 'vitest';
import { formatRelativeDate } from '../../../src/util/dateFormat';

const NOW = new Date('2026-05-22T12:00:00Z');

describe('formatRelativeDate', () => {
	it('returns "just now" for sub-minute deltas', () => {
		expect(formatRelativeDate(new Date(NOW.getTime() - 30_000), NOW)).toBe('just now');
	});

	it('formats minutes/hours/days correctly with singular/plural', () => {
		expect(formatRelativeDate(new Date(NOW.getTime() - 60_000), NOW)).toBe('1 minute ago');
		expect(formatRelativeDate(new Date(NOW.getTime() - 5 * 60_000), NOW)).toBe('5 minutes ago');
		expect(formatRelativeDate(new Date(NOW.getTime() - 3 * 60 * 60_000), NOW)).toBe('3 hours ago');
		expect(formatRelativeDate(new Date(NOW.getTime() - 2 * 24 * 60 * 60_000), NOW)).toBe('2 days ago');
		expect(formatRelativeDate(new Date(NOW.getTime() - 3 * 7 * 24 * 60 * 60_000), NOW)).toBe('3 weeks ago');
	});

	it('falls back to year granularity for very old dates', () => {
		const twoYearsAgo = new Date(NOW.getTime() - 2 * 365 * 24 * 60 * 60_000);
		expect(formatRelativeDate(twoYearsAgo, NOW)).toBe('2 years ago');
	});

	it('parses ISO strings', () => {
		expect(formatRelativeDate('2026-05-22T11:00:00Z', NOW)).toBe('1 hour ago');
	});

	it('returns the original string when parse fails', () => {
		expect(formatRelativeDate('not-a-date', NOW)).toBe('not-a-date');
	});

	it('returns an empty string for empty/undefined input', () => {
		expect(formatRelativeDate(undefined, NOW)).toBe('');
		expect(formatRelativeDate('', NOW)).toBe('');
	});

	it('uses a date-only fallback for future timestamps (clock skew)', () => {
		const tomorrow = new Date(NOW.getTime() + 24 * 60 * 60_000);
		expect(formatRelativeDate(tomorrow, NOW)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});
});
