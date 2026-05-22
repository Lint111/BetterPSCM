import { describe, it, expect } from 'vitest';

// Pull the parser via the backend module — it's exported alongside the
// CliBackend class so tests can exercise it without instantiating cm.
import { parseUpdateProgressLine } from '../../../src/core/backendCli';

describe('parseUpdateProgressLine', () => {
	it('returns the path for a bare workspace-relative line', () => {
		expect(parseUpdateProgressLine('Assets/Scripts/Foo.cs')).toBe('Assets/Scripts/Foo.cs');
	});

	it('strips surrounding whitespace', () => {
		expect(parseUpdateProgressLine('   Assets/Scripts/Foo.cs   ')).toBe('Assets/Scripts/Foo.cs');
	});

	it('skips STATUS phase headers', () => {
		expect(parseUpdateProgressLine('STATUS phase=apply')).toBeUndefined();
	});

	it('skips Total summary footer', () => {
		expect(parseUpdateProgressLine('Total 12 updated')).toBeUndefined();
	});

	it('skips conflict lines so progress stays on touched files', () => {
		expect(parseUpdateProgressLine('Conflict in Assets/Scripts/Foo.cs')).toBeUndefined();
		expect(parseUpdateProgressLine('conflict')).toBeUndefined();
	});

	it('returns undefined for empty / non-path lines', () => {
		expect(parseUpdateProgressLine('')).toBeUndefined();
		expect(parseUpdateProgressLine('   ')).toBeUndefined();
		// Bare numeric / marker tokens that look nothing like a path.
		expect(parseUpdateProgressLine('42')).toBeUndefined();
	});

	it('accepts Windows-style backslash paths', () => {
		expect(parseUpdateProgressLine('Assets\\Scripts\\Foo.cs')).toBe('Assets\\Scripts\\Foo.cs');
	});

	it('accepts single-file names with extensions (no slash)', () => {
		expect(parseUpdateProgressLine('README.md')).toBe('README.md');
	});
});
