import { describe, it, expect, vi, beforeEach } from 'vitest';
import { window, commands } from '../../mocks/vscode';

vi.mock('../../../src/util/logger', () => ({
	log: vi.fn(),
	logError: vi.fn(),
}));

vi.mock('../../../src/api/client', () => ({
	getWorkspaceGuid: () => 'guid-1',
}));

vi.mock('../../../src/core/backend', () => ({
	getBackend: () => ({}),
}));

// Force workspaceFolders to a single fake root so vscode.Uri.joinPath produces
// a deterministic result. The mock's joinPath collapses slashes for us.
import * as vscodeMock from '../../mocks/vscode';
(vscodeMock.workspace as any).workspaceFolders = [
	{ uri: vscodeMock.Uri.file('/ws') },
];
(vscodeMock.workspace as any).asRelativePath = (uri: any) => {
	if (typeof uri === 'string') return uri;
	const p = (uri.path ?? uri.fsPath ?? '').replace(/^\/ws\//, '');
	return p;
};

import { registerDiffAgainstCommands } from '../../../src/commands/diffAgainst';
import { COMMANDS } from '../../../src/constants';

const CONFLICT = {
	path: 'Assets/Scripts/Foo.cs',
	conflictIndex: 0,
	srcRevSpec: 'cs:41',
	dstRevSpec: 'cs:40',
	baseRevSpec: 'cs:35',
	resolution: 'unresolved' as const,
};

function makeTree(status: any) {
	return {
		getLastStatus: () => status,
		refresh: vi.fn(),
	};
}

describe('diffAgainst commands', () => {
	let handlers: Record<string, Function>;

	beforeEach(() => {
		vi.clearAllMocks();
		handlers = {};
		commands.registerCommand.mockImplementation((cmd: string, h: Function) => {
			handlers[cmd] = h;
			return { dispose: vi.fn() };
		});
	});

	it('registers showDiffAgainst + two pinned variants', () => {
		const tree = makeTree({ record: undefined });
		registerDiffAgainstCommands({ subscriptions: { push: vi.fn() } } as any, tree as any);
		expect(handlers[COMMANDS.showDiffAgainst]).toBeDefined();
		expect(handlers[COMMANDS.diffAgainstMergeSrc]).toBeDefined();
		expect(handlers[COMMANDS.diffAgainstMergeDst]).toBeDefined();
	});

	it('shows a QuickPick with merge contributors when the path is in the pending merge', async () => {
		const tree = makeTree({
			record: { conflicts: [CONFLICT], autoResolved: [], mergedPaths: [] },
		});
		registerDiffAgainstCommands({ subscriptions: { push: vi.fn() } } as any, tree as any);

		window.showQuickPick.mockResolvedValue({ value: 'mergeSrc' });
		await handlers[COMMANDS.showDiffAgainst]({ path: 'Assets/Scripts/Foo.cs' });

		const pickArgs = window.showQuickPick.mock.calls[0][0];
		expect(pickArgs).toHaveLength(3);
		expect(pickArgs[1].description).toBe('cs:41');
		expect(pickArgs[2].description).toBe('cs:40');
		expect(commands.executeCommand).toHaveBeenCalledWith(
			'vscode.diff',
			expect.anything(),
			expect.anything(),
			expect.stringContaining('Merge Source'),
		);
	});

	it('skips the QuickPick when called with a fixed mergeSrc target', async () => {
		const tree = makeTree({
			record: { conflicts: [CONFLICT], autoResolved: [], mergedPaths: [] },
		});
		registerDiffAgainstCommands({ subscriptions: { push: vi.fn() } } as any, tree as any);

		await handlers[COMMANDS.diffAgainstMergeSrc]({ path: 'Assets/Scripts/Foo.cs' });
		expect(window.showQuickPick).not.toHaveBeenCalled();
		expect(commands.executeCommand).toHaveBeenCalledWith(
			'vscode.diff',
			expect.anything(),
			expect.anything(),
			expect.stringContaining('Merge Source'),
		);
	});

	it('defaults to base when no pending merge tracks the path', async () => {
		const tree = makeTree({ record: undefined });
		registerDiffAgainstCommands({ subscriptions: { push: vi.fn() } } as any, tree as any);

		await handlers[COMMANDS.showDiffAgainst]({ path: 'Assets/Scripts/Foo.cs' });

		expect(window.showQuickPick).not.toHaveBeenCalled();
		expect(commands.executeCommand).toHaveBeenCalledWith(
			'vscode.diff',
			expect.anything(),
			expect.anything(),
			expect.stringContaining('Base'),
		);
	});

	it('falls back to base + warns when mergeSrc is requested but the path is untracked', async () => {
		const tree = makeTree({ record: { conflicts: [], autoResolved: [], mergedPaths: [] } });
		registerDiffAgainstCommands({ subscriptions: { push: vi.fn() } } as any, tree as any);

		await handlers[COMMANDS.diffAgainstMergeSrc]({ path: 'Assets/Scripts/Untracked.cs' });

		expect(window.showWarningMessage).toHaveBeenCalledWith(
			expect.stringContaining('No pending-merge record'),
		);
		expect(commands.executeCommand).toHaveBeenCalledWith(
			'vscode.diff',
			expect.anything(),
			expect.anything(),
			expect.stringContaining('Base'),
		);
	});

	it('warns when no file can be resolved from arguments', async () => {
		const tree = makeTree({ record: undefined });
		registerDiffAgainstCommands({ subscriptions: { push: vi.fn() } } as any, tree as any);

		// Override activeTextEditor to undefined so the path resolution truly fails.
		(window as any).activeTextEditor = undefined;

		await handlers[COMMANDS.showDiffAgainst]();
		expect(window.showWarningMessage).toHaveBeenCalledWith(
			expect.stringContaining('No file selected'),
		);
		expect(commands.executeCommand).not.toHaveBeenCalled();
	});
});
