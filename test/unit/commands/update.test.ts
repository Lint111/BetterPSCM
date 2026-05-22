import { describe, it, expect, vi, beforeEach } from 'vitest';
import { window, commands } from '../../mocks/vscode';

vi.mock('../../../src/util/logger', () => ({
	logError: vi.fn(),
}));

const updateWorkspace = vi.fn();
vi.mock('../../../src/core/workspace', () => ({
	updateWorkspace: (...args: unknown[]) => updateWorkspace(...args),
}));

const getPendingMergeStatus = vi.fn();
vi.mock('../../../src/core/backend', () => ({
	getBackend: () => ({ getPendingMergeStatus }),
}));

import { registerUpdateCommands } from '../../../src/commands/update';
import { COMMANDS } from '../../../src/constants';

describe('update workspace command', () => {
	let handlers: Record<string, Function>;
	let provider: any;

	beforeEach(() => {
		vi.clearAllMocks();
		handlers = {};
		commands.registerCommand.mockImplementation((cmd: string, h: Function) => {
			handlers[cmd] = h;
			return { dispose: vi.fn() };
		});
		provider = { refresh: vi.fn().mockResolvedValue(undefined) };
		registerUpdateCommands({ subscriptions: { push: vi.fn() } } as any, provider);
	});

	it('shows a plain success toast when there are no conflicts', async () => {
		updateWorkspace.mockResolvedValue({ updatedFiles: 12, conflicts: [] });

		await handlers[COMMANDS.update]();

		expect(window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('12 file(s)'));
		expect(window.showWarningMessage).not.toHaveBeenCalled();
		expect(provider.refresh).toHaveBeenCalled();
	});

	// P6 (0.5.3): conflict surface now routes to the SCM panel instead of
	// dumping plaintext.
	it('offers View in SCM Panel when conflicts are present', async () => {
		updateWorkspace.mockResolvedValue({ updatedFiles: 5, conflicts: ['Foo.cs', 'Bar.cs'] });
		getPendingMergeStatus.mockResolvedValue({ record: undefined });
		window.showWarningMessage.mockResolvedValue('View in SCM Panel');

		await handlers[COMMANDS.update]();

		const actions = window.showWarningMessage.mock.calls[0].slice(1);
		expect(actions).toContain('View in SCM Panel');
		expect(actions).not.toContain('View Pending Merge');
		expect(commands.executeCommand).toHaveBeenCalledWith('workbench.view.scm');
	});

	it('adds View Pending Merge when a pending merge record exists', async () => {
		updateWorkspace.mockResolvedValue({ updatedFiles: 5, conflicts: ['Foo.cs'] });
		getPendingMergeStatus.mockResolvedValue({
			record: { conflicts: [], autoResolved: [], mergedPaths: [] },
		});
		window.showWarningMessage.mockResolvedValue('View Pending Merge');

		await handlers[COMMANDS.update]();

		const actions = window.showWarningMessage.mock.calls[0].slice(1);
		expect(actions).toContain('View Pending Merge');
		expect(commands.executeCommand).toHaveBeenCalledWith('bpscm.pendingMergeView.focus');
	});

	it('does not crash when the user dismisses the conflict toast', async () => {
		updateWorkspace.mockResolvedValue({ updatedFiles: 5, conflicts: ['Foo.cs'] });
		getPendingMergeStatus.mockResolvedValue({ record: undefined });
		window.showWarningMessage.mockResolvedValue(undefined);

		await handlers[COMMANDS.update]();

		// Neither SCM nor pending-merge focus called.
		expect(commands.executeCommand).not.toHaveBeenCalledWith('workbench.view.scm');
		expect(commands.executeCommand).not.toHaveBeenCalledWith('bpscm.pendingMergeView.focus');
	});
});
