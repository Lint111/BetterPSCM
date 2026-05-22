import { describe, it, expect, vi, beforeEach } from 'vitest';
import { window, commands } from '../../mocks/vscode';

vi.mock('../../../src/core/workspace', () => ({
	listBranches: vi.fn(),
	createBranch: vi.fn(),
	deleteBranch: vi.fn(),
	getCurrentBranch: vi.fn(),
}));

vi.mock('../../../src/commands/branchSwitch', () => ({
	safeSwitchBranch: vi.fn(),
}));

vi.mock('../../../src/util/logger', () => ({
	logError: vi.fn(),
}));

import { registerBranchCommands } from '../../../src/commands/branch';
import { listBranches, createBranch, deleteBranch, getCurrentBranch } from '../../../src/core/workspace';
import { safeSwitchBranch } from '../../../src/commands/branchSwitch';
import { COMMANDS } from '../../../src/constants';

const mockListBranches = vi.mocked(listBranches);
const mockCreateBranch = vi.mocked(createBranch);
const mockDeleteBranch = vi.mocked(deleteBranch);
const mockSafeSwitchBranch = vi.mocked(safeSwitchBranch);
const mockGetCurrentBranch = vi.mocked(getCurrentBranch);

describe('branch commands', () => {
	let registeredHandlers: Record<string, Function>;
	let mockProvider: any;

	beforeEach(() => {
		vi.clearAllMocks();
		registeredHandlers = {};

		commands.registerCommand.mockImplementation((cmd: string, handler: Function) => {
			registeredHandlers[cmd] = handler;
			return { dispose: vi.fn() };
		});

		mockProvider = {
			refresh: vi.fn().mockResolvedValue(undefined),
		};

		registerBranchCommands(
			{ subscriptions: { push: vi.fn() } } as any,
			mockProvider as any,
		);
	});

	it('registers all three branch commands', () => {
		expect(registeredHandlers[COMMANDS.switchBranch]).toBeDefined();
		expect(registeredHandlers[COMMANDS.createBranch]).toBeDefined();
		expect(registeredHandlers[COMMANDS.deleteBranch]).toBeDefined();
	});

	describe('switchBranch', () => {
		it('shows QuickPick and switches', async () => {
			mockListBranches.mockResolvedValue([
				{ id: 1, name: '/main', owner: 'user', date: '', isMain: true },
				{ id: 2, name: '/main/feature', owner: 'dev', date: '', isMain: false },
			]);
			mockGetCurrentBranch.mockResolvedValue('/main');
			window.showQuickPick.mockResolvedValue({ label: '/main/feature' });
			mockSafeSwitchBranch.mockResolvedValue('switched');

			await registeredHandlers[COMMANDS.switchBranch]();

			expect(mockSafeSwitchBranch).toHaveBeenCalledWith('/main/feature', mockProvider);
			expect(mockProvider.refresh).toHaveBeenCalled();
		});

		it('filters current branch from QuickPick', async () => {
			mockListBranches.mockResolvedValue([
				{ id: 1, name: '/main', owner: 'user', date: '', isMain: true },
				{ id: 2, name: '/main/feature', owner: 'dev', date: '', isMain: false },
			]);
			mockGetCurrentBranch.mockResolvedValue('/main');
			window.showQuickPick.mockResolvedValue({ label: '/main/feature' });

			await registeredHandlers[COMMANDS.switchBranch]();

			const quickPickItems = window.showQuickPick.mock.calls[0][0];
			expect(quickPickItems).toHaveLength(1);
			expect(quickPickItems[0].label).toBe('/main/feature');
		});

		it('does nothing when user cancels QuickPick', async () => {
			mockListBranches.mockResolvedValue([]);
			mockGetCurrentBranch.mockResolvedValue(undefined);
			window.showQuickPick.mockResolvedValue(undefined);

			await registeredHandlers[COMMANDS.switchBranch]();
			expect(mockSafeSwitchBranch).not.toHaveBeenCalled();
		});

		// P2 (0.5.3): the branches tree passes the target name as the first
		// argument. switchBranch must short-circuit the QuickPick in that case
		// (otherwise the user gets asked twice — clicked a branch, then has
		// to pick from the list again).
		it('switches directly when called with a branch name (no QuickPick)', async () => {
			mockSafeSwitchBranch.mockResolvedValue('switched');

			await registeredHandlers[COMMANDS.switchBranch]('/main/feature');

			expect(window.showQuickPick).not.toHaveBeenCalled();
			expect(mockListBranches).not.toHaveBeenCalled();
			expect(mockSafeSwitchBranch).toHaveBeenCalledWith('/main/feature', mockProvider);
			expect(mockProvider.refresh).toHaveBeenCalled();
		});

		it('falls back to QuickPick when argument is empty or non-string', async () => {
			// Boolean / object args (e.g., accidental event-handler invocation)
			// should still trigger the QuickPick flow rather than crash.
			mockListBranches.mockResolvedValue([
				{ id: 2, name: '/main/feature', owner: 'dev', date: '', isMain: false },
			]);
			mockGetCurrentBranch.mockResolvedValue('/main');
			window.showQuickPick.mockResolvedValue({ label: '/main/feature' });
			mockSafeSwitchBranch.mockResolvedValue('switched');

			await registeredHandlers[COMMANDS.switchBranch]('');
			expect(window.showQuickPick).toHaveBeenCalled();
		});
	});

	describe('createBranch', () => {
		it('creates branch from input', async () => {
			window.showInputBox.mockResolvedValue('/main/newBranch');
			mockCreateBranch.mockResolvedValue({
				id: 3, name: '/main/newBranch', owner: '', date: '', isMain: false,
			});

			await registeredHandlers[COMMANDS.createBranch]();

			expect(mockCreateBranch).toHaveBeenCalledWith('/main/newBranch');
		});

		it('does nothing when user cancels input', async () => {
			window.showInputBox.mockResolvedValue(undefined);

			await registeredHandlers[COMMANDS.createBranch]();
			expect(mockCreateBranch).not.toHaveBeenCalled();
		});
	});

	describe('deleteBranch', () => {
		it('deletes branch after confirmation', async () => {
			mockListBranches.mockResolvedValue([
				{ id: 1, name: '/main', owner: 'user', date: '', isMain: true },
				{ id: 5, name: '/main/old', owner: 'dev', date: '', isMain: false },
			]);
			mockGetCurrentBranch.mockResolvedValue('/main');
			window.showQuickPick.mockResolvedValue({ label: '/main/old' });
			window.showWarningMessage.mockResolvedValue('Delete Branch');

			await registeredHandlers[COMMANDS.deleteBranch]();

			expect(mockDeleteBranch).toHaveBeenCalledWith(5);
		});

		it('does not show current branch in picker', async () => {
			mockListBranches.mockResolvedValue([
				{ id: 1, name: '/main', owner: 'user', date: '', isMain: true },
				{ id: 5, name: '/main/old', owner: 'dev', date: '', isMain: false },
			]);
			mockGetCurrentBranch.mockResolvedValue('/main');
			window.showQuickPick.mockResolvedValue(undefined);

			await registeredHandlers[COMMANDS.deleteBranch]();

			const quickPickItems = window.showQuickPick.mock.calls[0][0];
			expect(quickPickItems).toHaveLength(1);
			expect(quickPickItems[0].label).toBe('/main/old');
			expect(mockDeleteBranch).not.toHaveBeenCalled();
		});

		it('does nothing when user cancels confirmation', async () => {
			mockListBranches.mockResolvedValue([
				{ id: 5, name: '/main/old', owner: 'dev', date: '', isMain: false },
			]);
			mockGetCurrentBranch.mockResolvedValue('/main');
			window.showQuickPick.mockResolvedValue({ label: '/main/old' });
			window.showWarningMessage.mockResolvedValue(undefined);

			await registeredHandlers[COMMANDS.deleteBranch]();

			expect(mockDeleteBranch).not.toHaveBeenCalled();
		});

		// W2 (0.5.3): branches tree's context menu passes the BranchTreeItem
		// directly. deleteBranch must extract the branch from it and skip the
		// QuickPick.
		it('deletes from a tree-item argument without showing the QuickPick', async () => {
			mockListBranches.mockResolvedValue([
				{ id: 1, name: '/main', owner: 'user', date: '', isMain: true },
				{ id: 9, name: '/main/old', owner: 'dev', date: '', isMain: false },
			]);
			mockGetCurrentBranch.mockResolvedValue('/main');
			window.showWarningMessage.mockResolvedValue('Delete Branch');

			const treeArg = { branch: { name: '/main/old', isCurrent: false } };
			await registeredHandlers[COMMANDS.deleteBranch](treeArg);

			expect(window.showQuickPick).not.toHaveBeenCalled();
			expect(mockDeleteBranch).toHaveBeenCalledWith(9);
		});

		it('refuses to delete the current branch', async () => {
			mockListBranches.mockResolvedValue([
				{ id: 1, name: '/main', owner: 'user', date: '', isMain: true },
			]);
			mockGetCurrentBranch.mockResolvedValue('/main');

			const treeArg = { branch: { name: '/main', isCurrent: true } };
			await registeredHandlers[COMMANDS.deleteBranch](treeArg);

			expect(window.showWarningMessage).toHaveBeenCalledWith(
				expect.stringContaining('Cannot delete the current branch'),
			);
			expect(mockDeleteBranch).not.toHaveBeenCalled();
		});
	});

	describe('copyBranchSpec', () => {
		// Tree-row Copy Branch Spec → clipboard write. Tests rely on the
		// vscode mock exposing env.clipboard.writeText.
		it('writes "br:<name>" to clipboard from a tree-item argument', async () => {
			const env = (await import('../../mocks/vscode')).env;
			env.clipboard.writeText.mockClear?.();
			env.clipboard.writeText.mockResolvedValue?.(undefined);

			const treeArg = { branch: { name: '/main/feature', isCurrent: false } };
			await registeredHandlers[COMMANDS.copyBranchSpec](treeArg);

			expect(env.clipboard.writeText).toHaveBeenCalledWith('br:/main/feature');
		});

		it('warns when called with no resolvable branch', async () => {
			await registeredHandlers[COMMANDS.copyBranchSpec](undefined);
			expect(window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('No branch selected'));
		});
	});
});
