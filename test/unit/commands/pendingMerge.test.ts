import { describe, it, expect, vi, beforeEach } from 'vitest';
import { window, commands } from '../../mocks/vscode';

vi.mock('../../../src/util/logger', () => ({
	log: vi.fn(),
	logError: vi.fn(),
}));

const abortMerge = vi.fn();
const clearPendingMerge = vi.fn();
const getMergeContributors = vi.fn();

vi.mock('../../../src/core/backend', () => ({
	getBackend: () => ({ abortMerge, clearPendingMerge, getMergeContributors }),
}));

import { registerPendingMergeCommands } from '../../../src/commands/pendingMerge';
import { COMMANDS } from '../../../src/constants';

describe('pendingMerge commands', () => {
	let handlers: Record<string, Function>;
	let provider: any;
	let tree: any;

	beforeEach(() => {
		vi.clearAllMocks();
		handlers = {};
		commands.registerCommand.mockImplementation((cmd: string, h: Function) => {
			handlers[cmd] = h;
			return { dispose: vi.fn() };
		});

		provider = { refresh: vi.fn().mockResolvedValue(undefined) };
		tree = { refresh: vi.fn() };

		registerPendingMergeCommands(
			{ subscriptions: { push: vi.fn() } } as any,
			provider,
			tree,
		);
	});

	it('registers all four pending-merge commands', () => {
		expect(handlers[COMMANDS.refreshPendingMerge]).toBeDefined();
		expect(handlers[COMMANDS.abortPendingMerge]).toBeDefined();
		expect(handlers[COMMANDS.clearPendingMerge]).toBeDefined();
		expect(handlers[COMMANDS.showMergeContributors]).toBeDefined();
	});

	describe('refreshPendingMerge', () => {
		it('forwards to the tree provider', () => {
			handlers[COMMANDS.refreshPendingMerge]();
			expect(tree.refresh).toHaveBeenCalled();
		});
	});

	describe('abortPendingMerge', () => {
		it('does nothing when user cancels the confirmation', async () => {
			window.showWarningMessage.mockResolvedValue(undefined);
			await handlers[COMMANDS.abortPendingMerge]();
			expect(abortMerge).not.toHaveBeenCalled();
		});

		it('aborts and refreshes the views when confirmed', async () => {
			window.showWarningMessage.mockResolvedValue('Abort Merge');
			abortMerge.mockResolvedValue({
				revertedChangesetId: 42,
				revertingChangesetId: 43,
				mergedPathsRestored: ['Assets/Foo.cs'],
				backupDir: '.plastic/bpscm/backups/2026-05-22',
				note: 'aborted',
			});

			await handlers[COMMANDS.abortPendingMerge]();

			expect(abortMerge).toHaveBeenCalled();
			expect(provider.refresh).toHaveBeenCalled();
			expect(tree.refresh).toHaveBeenCalled();
			expect(window.showInformationMessage).toHaveBeenCalled();
		});

		it('surfaces backend errors as an error toast', async () => {
			window.showWarningMessage.mockResolvedValue('Abort Merge');
			abortMerge.mockRejectedValue(new Error('no pending merge'));
			await handlers[COMMANDS.abortPendingMerge]();
			// P11 (0.5.3): error toasts now include a "View Output" follow-up.
			expect(window.showErrorMessage).toHaveBeenCalledWith(
				expect.stringContaining('no pending merge'),
				'View Output',
			);
		});
	});

	describe('clearPendingMerge', () => {
		it('skips when user cancels', async () => {
			window.showWarningMessage.mockResolvedValue(undefined);
			await handlers[COMMANDS.clearPendingMerge]();
			expect(clearPendingMerge).not.toHaveBeenCalled();
		});

		it('clears the record + refreshes when confirmed', async () => {
			window.showWarningMessage.mockResolvedValue('Clear Record');
			clearPendingMerge.mockResolvedValue(undefined);

			await handlers[COMMANDS.clearPendingMerge]();
			expect(clearPendingMerge).toHaveBeenCalled();
			expect(tree.refresh).toHaveBeenCalled();
		});
	});

	describe('showMergeContributors', () => {
		it('warns when no path can be resolved from args', async () => {
			await handlers[COMMANDS.showMergeContributors](undefined);
			expect(window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('No merge-touched'));
			expect(getMergeContributors).not.toHaveBeenCalled();
		});

		it('looks up contributors for a tree-item arg', async () => {
			getMergeContributors.mockResolvedValue({
				path: 'Assets/Foo.cs',
				srcRevSpec: 'cs:41',
				dstRevSpec: 'cs:40',
				baseRevSpec: 'cs:35',
				resolution: 'destination',
				pending: false,
			});
			window.showInformationMessage.mockResolvedValue(undefined);

			await handlers[COMMANDS.showMergeContributors]({ path: 'Assets/Foo.cs', kind: 'autoResolved' });

			expect(getMergeContributors).toHaveBeenCalledWith('Assets/Foo.cs');
			expect(window.showInformationMessage).toHaveBeenCalled();
		});

		it('routes backend errors to an error toast', async () => {
			getMergeContributors.mockRejectedValue(new Error('path not tracked'));
			await handlers[COMMANDS.showMergeContributors]({ path: 'Assets/Foo.cs' });
			expect(window.showErrorMessage).toHaveBeenCalledWith(
				expect.stringContaining('path not tracked'),
				'View Output',
			);
		});
	});
});
