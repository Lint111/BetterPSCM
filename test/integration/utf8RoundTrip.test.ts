/**
 * Integration regression guard for GitHub issue #1 — non-English text was
 * displayed garbled in the diff view because `catRevision` round-tripped
 * cm.exe's stdout through a JS string with `Buffer.from(stdout, 'binary')`,
 * which truncated every multi-byte UTF-8 codepoint to its low byte.
 *
 * 0.5.1 fix: catRevision always streams cm stdout through a temp file and
 * reads it back as a Buffer — no string round-trip. This test creates a
 * file with Japanese / Chinese / emoji content on a scratch branch, fetches
 * it via getFileContent, and asserts byte equality with the original.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { createIntegrationFixture, ensureFixturesRoot, IntegrationFixture } from './fixture';

describe('UTF-8 round trip via getFileContent (integration, GitHub #1)', () => {
	let fx: IntegrationFixture;
	const scratchBranches: string[] = [];

	beforeAll(async () => {
		await ensureFixturesRoot();
	});

	beforeEach(async () => {
		fx = await createIntegrationFixture();
	});

	afterEach(async () => {
		if (!fx) return;
		try { await fx.rawCm(['switch', 'br:/main']); } catch { /* best-effort */ }
		// Delete in reverse order in case any merge-link sneaked in.
		const branches = scratchBranches.splice(0).reverse();
		for (const br of branches) {
			await fx.rawCm(['branch', 'delete', br, '--delete-changesets']).catch(() => { /* best-effort */ });
		}
		await fx.cleanup();
	});

	async function makeScratchBranch(label: string): Promise<string> {
		const name = `bpscm-utf8-${label}-${Date.now().toString(36)}`;
		const spec = `br:/main/${name}`;
		const r = await fx.rawCm(['branch', 'create', `/main/${name}`]);
		if (r.exitCode !== 0) {
			throw new Error(`branch create failed: ${r.stderr || r.stdout}`);
		}
		scratchBranches.push(spec);
		return spec;
	}

	it('round-trips Japanese / mixed-script / emoji bytes via getFileContent', async () => {
		const src = await makeScratchBranch('mixed');
		await fx.rawCm(['switch', src]);

		// Commit a file with content that the v0.4 latin1-truncation bug
		// would have destroyed: Japanese hiragana, Han ideographs, an em-dash,
		// accented Latin, and an emoji that occupies 4 UTF-8 bytes.
		const original = Buffer.from(
			'こんにちは — café 漢字テスト 🌸\nsecond line: 日本語 + ASCII\n',
			'utf8',
		);
		const relPath = `${fx.scratchDir}/utf8-roundtrip.txt`;
		writeFileSync(join(fx.workspaceRoot, relPath), original);
		await fx.backend.addToSourceControl([relPath]);
		await fx.backend.checkin([relPath], 'GitHub #1: UTF-8 round trip fixture');

		// Fetch through the production code path that diff-view uses.
		const fetched = await fx.backend.getFileContent(`serverpath:/${relPath}`);
		expect(fetched).toBeDefined();
		expect(Buffer.from(fetched!).equals(original)).toBe(true);

		// And the JS-string decode of the result should be exactly the
		// human-readable form — proves it's not garbage after Node-level decode.
		const text = Buffer.from(fetched!).toString('utf8');
		expect(text).toContain('こんにちは');
		expect(text).toContain('café');
		expect(text).toContain('🌸');
	});

	it('round-trips raw binary bytes (covers the PNG/asset case)', async () => {
		const src = await makeScratchBranch('binary');
		await fx.rawCm(['switch', src]);

		// 16 bytes spanning the full 0x00–0xFF range plus a known PNG header
		// prefix. If any byte got squished through a string decode this fails.
		const original = Buffer.from([
			0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
			0x00, 0xFF, 0xC3, 0xA9, 0xE2, 0x80, 0x94, 0xF0,
		]);
		const relPath = `${fx.scratchDir}/binary-fixture.bin`;
		writeFileSync(join(fx.workspaceRoot, relPath), original);
		await fx.backend.addToSourceControl([relPath]);
		await fx.backend.checkin([relPath], 'GitHub #1: binary fixture');

		const fetched = await fx.backend.getFileContent(`serverpath:/${relPath}`);
		expect(fetched).toBeDefined();
		expect(Buffer.from(fetched!).equals(original)).toBe(true);
	});
});
