/**
 * Integration test for the C5 getWorkcopyDiff path against real cm.exe.
 *
 * Modifies the fixture's anchor.txt in-place, runs getWorkcopyDiff, and
 * asserts the unified diff shows the modification. This proves the real
 * cm cat → diff text pipeline works end-to-end.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { createIntegrationFixture, ensureFixturesRoot, IntegrationFixture } from './fixture';

describe('getWorkcopyDiff (integration, C5)', () => {
	let fx: IntegrationFixture;

	beforeAll(async () => {
		await ensureFixturesRoot();
	});

	beforeEach(async () => {
		fx = await createIntegrationFixture();
	});

	afterEach(async () => {
		if (fx) await fx.cleanup();
	});

	it('returns unchanged=true for an untouched file', async () => {
		const result = await fx.backend.getWorkcopyDiff(fx.anchorPath);
		expect(result.unchanged).toBe(true);
		expect(result.isBinary).toBe(false);
		expect(result.diff).toBe('');
	});

	it('returns unified-diff text when the anchor is modified', async () => {
		fx.modifyAnchor('modified anchor content for C5 integration test\n');

		const result = await fx.backend.getWorkcopyDiff(fx.anchorPath);
		expect(result.unchanged).toBe(false);
		expect(result.isBinary).toBe(false);
		// The new content must appear as a + line, the base content as a - line.
		expect(result.diff).toMatch(/^\+modified anchor content for C5 integration test$/m);
		expect(result.diff).toMatch(/^-bpscm-integration-anchor$/m);
	});

	it('size counters reflect both sides', async () => {
		fx.modifyAnchor('xxxxxxx\n');  // 8 bytes
		const result = await fx.backend.getWorkcopyDiff(fx.anchorPath);
		expect(result.workcopyBytes).toBe(8);
		expect(result.comparisonBytes).toBeGreaterThan(0);
	});
});
