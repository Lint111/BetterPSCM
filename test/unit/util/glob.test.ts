/**
 * Tests for the minimal glob matcher used by F13 protectedPaths.
 * Keep the contract explicit so future C7 refinements can't silently break
 * the DA-protected `docs/**` case that motivated this util.
 */
import { describe, it, expect } from 'vitest';
import { globToRegExp, matchesAnyGlob, normalizeForGlob } from '../../../src/util/glob';

describe('globToRegExp', () => {
	it('matches a literal file path', () => {
		const re = globToRegExp('docs/index.md');
		expect(re.test('docs/index.md')).toBe(true);
		expect(re.test('docs/other.md')).toBe(false);
	});

	it('* matches one segment only', () => {
		const re = globToRegExp('docs/*.md');
		expect(re.test('docs/index.md')).toBe(true);
		expect(re.test('docs/sub/nested.md')).toBe(false);
	});

	it('** matches any number of segments (including zero)', () => {
		const re = globToRegExp('docs/**');
		expect(re.test('docs/index.md')).toBe(true);
		expect(re.test('docs/sub/nested.md')).toBe(true);
		expect(re.test('docs')).toBe(true);
		expect(re.test('Assets/code.cs')).toBe(false);
	});

	it('** in the middle traverses any depth', () => {
		const re = globToRegExp('docs/**/api.md');
		expect(re.test('docs/api.md')).toBe(true);
		expect(re.test('docs/v1/api.md')).toBe(true);
		expect(re.test('docs/v1/sub/api.md')).toBe(true);
		expect(re.test('docs/api/other.md')).toBe(false);
	});

	it('** as a prefix matches anywhere from root', () => {
		const re = globToRegExp('**/secrets.txt');
		expect(re.test('secrets.txt')).toBe(true);
		expect(re.test('dir/secrets.txt')).toBe(true);
		expect(re.test('a/b/c/secrets.txt')).toBe(true);
		expect(re.test('secrets.txt.bak')).toBe(false);
	});

	it('? matches one non-slash character', () => {
		const re = globToRegExp('docs/v?.md');
		expect(re.test('docs/v1.md')).toBe(true);
		expect(re.test('docs/v.md')).toBe(false);
		expect(re.test('docs/v10.md')).toBe(false);
	});

	it('character classes work', () => {
		const re = globToRegExp('docs/v[12].md');
		expect(re.test('docs/v1.md')).toBe(true);
		expect(re.test('docs/v2.md')).toBe(true);
		expect(re.test('docs/v3.md')).toBe(false);
	});

	it('escapes regex metacharacters in literal segments', () => {
		const re = globToRegExp('docs/file.with.dots.md');
		expect(re.test('docs/file.with.dots.md')).toBe(true);
		expect(re.test('docs/fileXwithXdotsXmd')).toBe(false);
	});

	it('throws on empty input', () => {
		expect(() => globToRegExp('')).toThrow();
	});
});

describe('normalizeForGlob', () => {
	it('converts backslashes to forward slashes', () => {
		expect(normalizeForGlob('docs\\sub\\foo.md')).toBe('docs/sub/foo.md');
	});

	it('strips leading slash', () => {
		expect(normalizeForGlob('/docs/foo.md')).toBe('docs/foo.md');
	});

	it('leaves already-normalized paths alone', () => {
		expect(normalizeForGlob('docs/foo.md')).toBe('docs/foo.md');
	});
});

describe('matchesAnyGlob', () => {
	it('matches against the first pattern that hits', () => {
		expect(matchesAnyGlob('docs/secret.md', ['**/secret.md', 'src/**'])).toBe(true);
	});

	it('handles server-relative paths', () => {
		expect(matchesAnyGlob('/docs/index.md', ['docs/**'])).toBe(true);
	});

	it('handles Windows-style paths', () => {
		expect(matchesAnyGlob('docs\\sub\\file.md', ['docs/**'])).toBe(true);
	});

	it('returns false when no pattern matches', () => {
		expect(matchesAnyGlob('Assets/code.cs', ['docs/**', '*.md'])).toBe(false);
	});

	it('returns false on empty pattern list (no protected paths configured)', () => {
		expect(matchesAnyGlob('anything', [])).toBe(false);
	});

	it('skips malformed patterns without throwing', () => {
		// Empty string in the list shouldn't tank the matcher.
		expect(matchesAnyGlob('docs/foo.md', ['', 'docs/**'])).toBe(true);
	});
});
