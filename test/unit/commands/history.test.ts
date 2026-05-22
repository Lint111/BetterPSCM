import { describe, it, expect, vi, beforeEach } from 'vitest';
import { window, commands, env, Uri, workspace } from '../../mocks/vscode';

vi.mock('../../../src/util/logger', () => ({
	logError: vi.fn(),
}));

const getFileHistory = vi.fn();
const getBlame = vi.fn();
vi.mock('../../../src/core/workspace', () => ({
	getFileHistory: (...args: unknown[]) => getFileHistory(...args),
	getBlame: (...args: unknown[]) => getBlame(...args),
}));

vi.mock('../../../src/api/client', () => ({
	getWorkspaceGuid: () => 'guid-1',
}));

// Stub activeTextEditor + asRelativePath used by the command.
(workspace as any).workspaceFolders = [{ uri: Uri.file('/ws') }];
(workspace as any).asRelativePath = (uri: any) => {
	if (typeof uri === 'string') return uri;
	return (uri.path ?? uri.fsPath ?? '').replace(/^\/ws\//, '');
};
(window as any).activeTextEditor = undefined;
(window as any).showTextDocument = vi.fn();
(workspace as any).openTextDocument = vi.fn().mockResolvedValue({});

import { registerHistoryCommands } from '../../../src/commands/history';
import { COMMANDS } from '../../../src/constants';

const ENTRIES = [
	{ revisionId: 200, changesetId: 42, branch: '/main', owner: 'lior', date: '2025-05-22', comment: 'two', type: 'changed' as const },
	{ revisionId: 100, changesetId: 30, branch: '/main', owner: 'lior', date: '2025-05-01', comment: 'one', type: 'changed' as const },
];

describe('showFileHistory follow-up', () => {
	let handlers: Record<string, Function>;

	beforeEach(() => {
		vi.clearAllMocks();
		handlers = {};
		commands.registerCommand.mockImplementation((cmd: string, h: Function) => {
			handlers[cmd] = h;
			return { dispose: vi.fn() };
		});
		registerHistoryCommands({ subscriptions: { push: vi.fn() } } as any);
	});

	it('shows a follow-up QuickPick after a revision is picked', async () => {
		getFileHistory.mockResolvedValue(ENTRIES);
		// 1st showQuickPick = revision picker, 2nd = follow-up. Pick cs:42 then cancel.
		window.showQuickPick
			.mockResolvedValueOnce({ entry: ENTRIES[0], parent: ENTRIES[1] })
			.mockResolvedValueOnce(undefined);

		await handlers[COMMANDS.showFileHistory](Uri.file('/ws/Assets/Foo.cs'));

		expect(window.showQuickPick).toHaveBeenCalledTimes(2);
	});

	it('opens vscode.diff between parent and picked revision', async () => {
		getFileHistory.mockResolvedValue(ENTRIES);
		window.showQuickPick
			.mockResolvedValueOnce({ entry: ENTRIES[0], parent: ENTRIES[1] })
			.mockResolvedValueOnce({ action: 'diff' });

		await handlers[COMMANDS.showFileHistory](Uri.file('/ws/Assets/Foo.cs'));

		expect(commands.executeCommand).toHaveBeenCalledWith(
			'vscode.diff',
			expect.anything(),
			expect.anything(),
			expect.stringContaining('cs:30 ↔ cs:42'),
		);
	});

	it('explains gracefully when there is no parent to diff against', async () => {
		// Only one entry — no parent for the oldest revision.
		getFileHistory.mockResolvedValue([ENTRIES[1]]);
		window.showQuickPick
			.mockResolvedValueOnce({ entry: ENTRIES[1], parent: undefined })
			.mockResolvedValueOnce({ action: 'diff' });

		await handlers[COMMANDS.showFileHistory](Uri.file('/ws/Assets/Foo.cs'));

		expect(window.showInformationMessage).toHaveBeenCalledWith(
			expect.stringContaining('No parent revision'),
		);
		expect(commands.executeCommand).not.toHaveBeenCalledWith('vscode.diff', expect.anything(), expect.anything(), expect.anything());
	});

	it('copies cs:N to the clipboard for the Copy action', async () => {
		getFileHistory.mockResolvedValue(ENTRIES);
		window.showQuickPick
			.mockResolvedValueOnce({ entry: ENTRIES[0], parent: ENTRIES[1] })
			.mockResolvedValueOnce({ action: 'copy' });
		env.clipboard.writeText.mockClear?.();
		env.clipboard.writeText.mockResolvedValue?.(undefined);

		await handlers[COMMANDS.showFileHistory](Uri.file('/ws/Assets/Foo.cs'));

		expect(env.clipboard.writeText).toHaveBeenCalledWith('cs:42');
	});

	it('focuses the history graph view for the Graph action', async () => {
		getFileHistory.mockResolvedValue(ENTRIES);
		window.showQuickPick
			.mockResolvedValueOnce({ entry: ENTRIES[0], parent: ENTRIES[1] })
			.mockResolvedValueOnce({ action: 'graph' });

		await handlers[COMMANDS.showFileHistory](Uri.file('/ws/Assets/Foo.cs'));

		expect(commands.executeCommand).toHaveBeenCalledWith('bpscm.historyGraphView.focus');
	});
});
