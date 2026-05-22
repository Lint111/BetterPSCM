import { describe, it, expect, vi, beforeEach } from 'vitest';
import { commands, workspace } from '../../mocks/vscode';

import { openDiffEditor } from '../../../src/util/diffView';
import { Uri } from '../../mocks/vscode';

describe('openDiffEditor', () => {
	let configStore: Record<string, unknown>;
	let getMock: ReturnType<typeof vi.fn>;
	let updateMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.clearAllMocks();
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
});
