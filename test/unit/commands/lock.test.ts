import { describe, it, expect, vi, beforeEach } from 'vitest';
import { window, commands } from '../../mocks/vscode';

vi.mock('../../../src/util/logger', () => ({
	logError: vi.fn(),
}));

const listLocks = vi.fn();
const releaseLocks = vi.fn();
const listLockRules = vi.fn();
const createLockRule = vi.fn();
const deleteLockRules = vi.fn();

vi.mock('../../../src/core/workspace', () => ({
	listLocks: (...args: unknown[]) => listLocks(...args),
	releaseLocks: (...args: unknown[]) => releaseLocks(...args),
	listLockRules: (...args: unknown[]) => listLockRules(...args),
	createLockRule: (...args: unknown[]) => createLockRule(...args),
	deleteLockRules: (...args: unknown[]) => deleteLockRules(...args),
}));

import { registerLockCommands } from '../../../src/commands/lock';
import { COMMANDS } from '../../../src/constants';

describe('lock commands', () => {
	let handlers: Record<string, Function>;

	beforeEach(() => {
		vi.clearAllMocks();
		handlers = {};
		commands.registerCommand.mockImplementation((cmd: string, h: Function) => {
			handlers[cmd] = h;
			return { dispose: vi.fn() };
		});
		registerLockCommands({ subscriptions: { push: vi.fn() } } as any);
	});

	describe('releaseLocks', () => {
		// P5 (0.5.3): the picker is the primary path, fallback to manual entry
		// when listLocks returns []. Tests both shapes.

		it('shows multi-select picker with locks from listLocks()', async () => {
			listLocks.mockResolvedValue([
				{ itemId: 14, name: 'Assets/Foo.png', owner: 'lior', date: '2025-04-05', branch: 'br:/main' },
				{ itemId: 15, name: 'Assets/Bar.psd', owner: 'alice', date: '2025-04-06' },
			]);
			window.showQuickPick.mockImplementation(async (items: any, opts: any) => {
				if (opts?.canPickMany) {
					// Picker simulating user choosing both rows
					return [items[0], items[1]];
				}
				// Mode picker
				return { label: 'Release' };
			});
			releaseLocks.mockResolvedValue(undefined);

			await handlers[COMMANDS.releaseLocks]();

			expect(window.showInputBox).not.toHaveBeenCalled();
			expect(releaseLocks).toHaveBeenCalledWith([14, 15], 'Release');
		});

		it('cancels gracefully when user dismisses the picker', async () => {
			listLocks.mockResolvedValue([
				{ itemId: 14, name: 'Assets/Foo.png', owner: 'lior', date: '' },
			]);
			window.showQuickPick.mockResolvedValueOnce(undefined);

			await handlers[COMMANDS.releaseLocks]();

			expect(releaseLocks).not.toHaveBeenCalled();
		});

		it('falls back to freeform input when listLocks returns []', async () => {
			listLocks.mockResolvedValue([]);
			window.showInputBox.mockResolvedValue('14, 15, junk');
			window.showQuickPick.mockResolvedValue({ label: 'Release' });
			releaseLocks.mockResolvedValue(undefined);

			await handlers[COMMANDS.releaseLocks]();

			expect(window.showInputBox).toHaveBeenCalled();
			expect(releaseLocks).toHaveBeenCalledWith([14, 15], 'Release');
		});

		it('falls back to freeform input when listLocks throws', async () => {
			listLocks.mockRejectedValue(new Error('cm lock list not supported'));
			window.showInputBox.mockResolvedValue('14');
			window.showQuickPick.mockResolvedValue({ label: 'Delete' });
			releaseLocks.mockResolvedValue(undefined);

			await handlers[COMMANDS.releaseLocks]();

			expect(releaseLocks).toHaveBeenCalledWith([14], 'Delete');
		});

		it('warns when freeform input has no valid IDs', async () => {
			listLocks.mockResolvedValue([]);
			window.showInputBox.mockResolvedValue('nope, junk');

			await handlers[COMMANDS.releaseLocks]();

			expect(window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('No valid item IDs'));
			expect(releaseLocks).not.toHaveBeenCalled();
		});
	});
});
