import * as vscode from 'vscode';
import type { PlasticScmProvider } from '../scm/plasticScmProvider';
import { listBranches, createBranch, deleteBranch, getCurrentBranch } from '../core/workspace';
import { safeSwitchBranch } from './branchSwitch';
import { COMMANDS } from '../constants';
import { logError } from '../util/logger';

export function registerBranchCommands(
	context: vscode.ExtensionContext,
	provider: PlasticScmProvider,
): void {
	context.subscriptions.push(
		// P2 (0.5.3): accept an optional branch argument so the branches tree
		// can click-to-switch directly. When called without arg (command palette,
		// status bar, or pre-W2 code paths) the QuickPick is shown.
		vscode.commands.registerCommand(COMMANDS.switchBranch, async (branchArg?: unknown) => {
			try {
				let targetBranch: string | undefined;
				if (typeof branchArg === 'string' && branchArg.length > 0) {
					targetBranch = branchArg;
				} else {
					const [branches, current] = await Promise.all([
						listBranches(),
						getCurrentBranch(),
					]);
					const items = branches
						.filter(b => b.name !== current)
						.map(b => ({
							label: b.name,
							description: b.isMain ? 'main' : b.owner,
						}));

					const picked = await vscode.window.showQuickPick(items, {
						placeHolder: 'Select branch to switch to',
					});
					if (!picked) return;
					targetBranch = picked.label;
				}

				const result = await safeSwitchBranch(targetBranch, provider);
				if (result === 'switched') {
					await provider.refresh();
					vscode.window.showInformationMessage(`Switched to ${targetBranch}`);
				}
			} catch (err) {
				logError('Switch branch failed', err);
				vscode.window.showErrorMessage(
					`Failed to switch branch: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.createBranch, async () => {
			try {
				const name = await vscode.window.showInputBox({
					prompt: 'Enter new branch name',
					placeHolder: '/main/my-feature',
				});

				if (!name) return;

				await createBranch(name);

				vscode.window.showInformationMessage(`Branch ${name} created`);
			} catch (err) {
				logError('Create branch failed', err);
				vscode.window.showErrorMessage(
					`Failed to create branch: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}),
	);

	context.subscriptions.push(
		// W2 (0.5.3): accept an optional argument. When invoked from the branches
		// tree's context menu, VS Code passes the BranchTreeItem instance —
		// we extract the branch info directly. When called from the palette,
		// we fall back to the QuickPick.
		vscode.commands.registerCommand(COMMANDS.deleteBranch, async (arg?: unknown) => {
			try {
				const [branches, current] = await Promise.all([
					listBranches(),
					getCurrentBranch(),
				]);

				let target: { id: number; name: string } | undefined;
				const argBranch = extractBranchFromTreeArg(arg);
				if (argBranch) {
					target = branches.find(b => b.name === argBranch);
					if (!target) {
						vscode.window.showWarningMessage(`Branch "${argBranch}" not found.`);
						return;
					}
				} else {
					const items = branches
						.filter(b => b.name !== current)
						.map(b => ({
							label: b.name,
							description: b.owner,
						}));

					const picked = await vscode.window.showQuickPick(items, {
						placeHolder: 'Select branch to delete',
					});
					if (!picked) return;
					target = branches.find(b => b.name === picked.label);
					if (!target) return;
				}

				if (target.name === current) {
					vscode.window.showWarningMessage('Cannot delete the current branch. Switch to another branch first.');
					return;
				}

				const answer = await vscode.window.showWarningMessage(
					`Delete branch "${target.name}"?\n\nThis cannot be undone if the branch has unique changesets that aren't reachable from elsewhere.`,
					{ modal: true },
					'Delete',
				);
				if (answer !== 'Delete') return;

				await deleteBranch(target.id);
				vscode.window.showInformationMessage(`Branch ${target.name} deleted`);
			} catch (err) {
				logError('Delete branch failed', err);
				vscode.window.showErrorMessage(
					`Failed to delete branch: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}),
	);

	// W2 (0.5.3): copy-branch-spec helper for the branches tree's context menu.
	// Useful when the user wants to paste a branch reference into a comment,
	// merge command, or external tool. Spec form matches Plastic conventions
	// ("br:<branchName>"), e.g. br:/main/feature/foo.
	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.copyBranchSpec, async (arg?: unknown) => {
			const name = extractBranchFromTreeArg(arg);
			if (!name) {
				vscode.window.showWarningMessage('No branch selected.');
				return;
			}
			await vscode.env.clipboard.writeText(`br:${name}`);
			vscode.window.showInformationMessage(`Copied "br:${name}" to clipboard.`);
		}),
	);
}

/**
 * Pull a branch name out of whatever VS Code passed as the command argument.
 * Tree-row context menus pass the underlying `getChildren` element (a
 * `BranchTreeItem`); inline commands may pass a plain string. Returns
 * undefined when no branch can be resolved.
 */
function extractBranchFromTreeArg(arg: unknown): string | undefined {
	if (typeof arg === 'string' && arg.length > 0) return arg;
	if (arg && typeof arg === 'object' && 'branch' in arg) {
		const branch = (arg as { branch?: { name?: string } }).branch;
		if (branch?.name) return branch.name;
	}
	return undefined;
}
