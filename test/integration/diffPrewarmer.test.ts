/**
 * Integration test for the 0.7.1 background diff prewarmer (T6 of
 * docs/plans/2026-05-24-0.7.1-cache-prewarm-design.md).
 *
 * Drives `DiffPrewarmer` against a real cm.exe and a real Plastic workspace
 * to verify the production wire pattern end-to-end:
 *   - filter by DIFF_CHANGE_TYPES happens in the prewarmer
 *   - the warm callback honors the size guard (`shouldPrewarm`)
 *   - the cache populated by the warm callback actually short-circuits the
 *     second invocation (no second cm spawn)
 *
 * What this does NOT cover (out of scope for integration testing):
 *   - VS Code's diff editor render path (no extension host available)
 *   - Click-latency at the UI layer
 *   - PlasticContentProvider itself (vscode-bound — exercised manually)
 *
 * The fake "cache" here is a `Map<string, Buffer>` populated by the warm
 * callback. It stands in for `PlasticContentProvider.cache` and lets the
 * test inspect what would have been warmed without booting the extension
 * host.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createIntegrationFixture, ensureFixturesRoot, type IntegrationFixture } from './fixture';
import { DiffPrewarmer } from '../../src/scm/diffPrewarmer';
import { shouldPrewarm } from '../../src/scm/prewarmSizeGuard';
import type { NormalizedChange } from '../../src/core/types';

describe('DiffPrewarmer (integration)', () => {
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

	it('warms the cache for a CH file via real cm round-trip', async () => {
		fx.modifyAnchor('integration prewarm — modified content\n');

		const cache = new Map<string, Buffer>();
		const fetchCount = { n: 0 };

		const prewarmer = new DiffPrewarmer(async (change) => {
			if (cache.has(change.path)) return;
			const ok = await shouldPrewarm({
				workspaceRoot: fx.workspaceRoot,
				relPath: change.path,
				maxBytes: 1_048_576,
			});
			if (!ok) return;
			fetchCount.n++;
			const bytes = await fx.backend.getBaseRevisionContent(change.path);
			if (bytes) cache.set(change.path, bytes);
		});

		const change: NormalizedChange = {
			path: fx.anchorPath,
			changeType: 'changed',
			dataType: 'File',
		};

		prewarmer.onStatusChanged([change]);
		await prewarmer.waitForIdle();

		expect(fetchCount.n).toBe(1);
		expect(cache.has(fx.anchorPath)).toBe(true);
		expect(cache.get(fx.anchorPath)?.toString('utf-8')).toBe(fx.anchorBaseContent);

		prewarmer.dispose();
	});

	it('size guard skips files over maxBytes', async () => {
		// Write a workcopy > 1 KiB and set the cap to 512 B. The base revision
		// is the 25-byte ANCHOR_BASE_CONTENT but the guard inspects the live
		// workcopy on disk, which is the side that exploded.
		fx.modifyAnchor('x'.repeat(2048));

		const warm = vi.fn().mockResolvedValue(undefined);
		const prewarmer = new DiffPrewarmer(async (change) => {
			const ok = await shouldPrewarm({
				workspaceRoot: fx.workspaceRoot,
				relPath: change.path,
				maxBytes: 512,
			});
			if (!ok) return;
			await warm(change);
		});

		prewarmer.onStatusChanged([{
			path: fx.anchorPath,
			changeType: 'changed',
			dataType: 'File',
		}]);
		await prewarmer.waitForIdle();

		expect(warm).not.toHaveBeenCalled();

		prewarmer.dispose();
	});

	it('second invocation hits cache — no second cm spawn', async () => {
		fx.modifyAnchor('cache-dedupe test content\n');

		const cache = new Map<string, Buffer>();
		const fetchCount = { n: 0 };

		const prewarmer = new DiffPrewarmer(async (change) => {
			if (cache.has(change.path)) return;
			fetchCount.n++;
			const bytes = await fx.backend.getBaseRevisionContent(change.path);
			if (bytes) cache.set(change.path, bytes);
		});

		const change: NormalizedChange = {
			path: fx.anchorPath,
			changeType: 'changed',
			dataType: 'File',
		};

		// First poll — cm round-trip.
		prewarmer.onStatusChanged([change]);
		await prewarmer.waitForIdle();
		expect(fetchCount.n).toBe(1);

		// Second poll with the same change — cache hit, no new cm spawn.
		prewarmer.onStatusChanged([change]);
		await prewarmer.waitForIdle();
		expect(fetchCount.n).toBe(1);

		prewarmer.dispose();
	});

	it('skips non-diffable change types entirely (added/deleted never reach the callback)', async () => {
		const warm = vi.fn().mockResolvedValue(undefined);
		const prewarmer = new DiffPrewarmer(warm);

		prewarmer.onStatusChanged([
			{ path: fx.anchorPath, changeType: 'added', dataType: 'File' },
			{ path: fx.anchorPath + '.deleted', changeType: 'deleted', dataType: 'File' },
			{ path: fx.anchorPath + '.private', changeType: 'private', dataType: 'File' },
		]);
		await prewarmer.waitForIdle();

		expect(warm).not.toHaveBeenCalled();

		prewarmer.dispose();
	});
});
