import { describe, it, expect, vi, beforeEach } from 'vitest';
import { commands, workspace } from '../../mocks/vscode';

import { openDiffEditor } from '../../../src/util/diffView';
import { Uri } from '../../mocks/vscode';

/** vscode.diff invocations recorded on the executeCommand mock. */
function diffCalls(): any[][] {
	return (commands.executeCommand as any).mock.calls.filter((c: any[]) => c[0] === 'vscode.diff');
}

/** Flush all pending microtasks (a macrotask runs after the microtask queue drains). */
function flush(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0));
}

describe('openDiffEditor', () => {
	let configStore: Record<string, unknown>;
	let getMock: ReturnType<typeof vi.fn>;
	let updateMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.clearAllMocks();
		// Drop any per-test executeCommand implementation (e.g. the deferred gate
		// used by the in-flight-guard test) so it never leaks into other tests.
		(commands.executeCommand as any).mockReset();
		// Reset the module-level `collapseEnsured` latch by re-importing —
		// vitest caches modules, so we instead test the public behaviour:
		// the first call updates the setting if it was off; subsequent calls
		// may skip the update. Both branches always call vscode.diff.
		configStore = { 'hideUnchangedRegions.enabled': false };
		getMock = vi.fn((key: string) => configStore[key]);
		updateMock = vi.fn(async (key: string, value: unknown) => {
			configStore[key] = value;
		});
		(workspace as any).getConfiguration = vi.fn(() => ({
			get: getMock,
			update: updateMock,
		}));
	});

	it('opens vscode.diff with the supplied URIs and title', async () => {
		const left = Uri.file('/ws/Foo.cs');
		const right = Uri.file('/ws/Foo.cs.working');
		await openDiffEditor(left, right, 'Foo.cs (Base ↔ Working)');

		expect(commands.executeCommand).toHaveBeenCalledWith(
			'vscode.diff',
			left,
			right,
			'Foo.cs (Base ↔ Working)',
		);
	});

	it('always calls vscode.diff regardless of whether the setting was already enabled', async () => {
		configStore['hideUnchangedRegions.enabled'] = true;
		await openDiffEditor(Uri.file('/a'), Uri.file('/b'), 'x');
		expect(commands.executeCommand).toHaveBeenCalledWith(
			'vscode.diff',
			expect.anything(),
			expect.anything(),
			'x',
		);
	});

	// --- 0.7.3: "Cannot add model because it already exists" fix ---

	it('marks plastic: diff sides with a stable fragment so they no longer share a model with the bare gutter/standalone URI', async () => {
		const left = Uri.from({ scheme: 'bpscm', authority: 'guid', path: '/Assets/Foo.cs', query: 'serverpath:/Assets/Foo.cs' });
		const right = Uri.file('/ws/Assets/Foo.cs');
		await openDiffEditor(left, right, 'Foo.cs');

		const call = diffCalls()[0];
		expect(call).toBeTruthy();
		const passedLeft = call[1];
		const passedRight = call[2];
		// The diff-side plastic URI is disambiguated by a fragment...
		expect(passedLeft.fragment).toBe('bpscm-diff');
		// ...so its string identity differs from the bare URI the QuickDiffProvider returns.
		expect(passedLeft.toString()).not.toBe(left.toString());
		// ...but the revSpec (the content-provider cache key) is untouched.
		expect(passedLeft.query).toBe('serverpath:/Assets/Foo.cs');
		// The working-copy (file:) side is passed through unchanged.
		expect(passedRight).toBe(right);
	});

	it('leaves non-plastic (file:) sides untouched (same reference)', async () => {
		const left = Uri.file('/a');
		const right = Uri.file('/b');
		await openDiffEditor(left, right, 't');
		const call = diffCalls()[0];
		expect(call[1]).toBe(left);
		expect(call[2]).toBe(right);
	});

	it('dedupes concurrent identical opens into a single vscode.diff (in-flight guard)', async () => {
		let release!: () => void;
		const gate = new Promise<void>(res => { release = res; });
		(commands.executeCommand as any).mockImplementation((cmd: string) =>
			cmd === 'vscode.diff' ? gate : undefined,
		);

		const left = Uri.from({ scheme: 'bpscm', authority: 'g', path: '/A', query: 'r' });
		const right = Uri.file('/ws/A');

		const p1 = openDiffEditor(left, right, 't');
		const p2 = openDiffEditor(left, right, 't');

		await flush();
		// Both callers are in flight, but only one diff editor was opened.
		expect(diffCalls().length).toBe(1);

		release();
		await Promise.all([p1, p2]);
		expect(diffCalls().length).toBe(1);

		// Once settled, a fresh open dispatches again (VS Code reveals/recreates).
		await openDiffEditor(left, right, 't');
		expect(diffCalls().length).toBe(2);
	});

	it('falls back to a single editor (vscode.open) when both sides resolve to the same URI', async () => {
		const u = Uri.from({ scheme: 'bpscm', authority: 'g', path: '/A', query: 'r' });
		await openDiffEditor(u, u, 't');
		expect(diffCalls().length).toBe(0);
		const openCall = (commands.executeCommand as any).mock.calls.find((c: any[]) => c[0] === 'vscode.open');
		expect(openCall).toBeTruthy();
	});
});
