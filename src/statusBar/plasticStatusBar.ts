import * as vscode from 'vscode';
import type { PlasticScmProvider } from '../scm/plasticScmProvider';
import { getCurrentBranch } from '../core/workspace';
import { COMMANDS } from '../constants';
import { logError } from '../util/logger';

/**
 * Status bar item showing current branch and pending changes count.
 */
export class PlasticStatusBar implements vscode.Disposable {
	private readonly branchItem: vscode.StatusBarItem;
	private readonly changesItem: vscode.StatusBarItem;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly provider: PlasticScmProvider) {
		this.branchItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
		this.branchItem.command = COMMANDS.switchBranch;
		this.branchItem.tooltip = 'BetterPSCM: Current Branch (click to switch)';

		this.changesItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
		// P9 (0.5.3): clicking the pending-changes badge used to fire a manual
		// refresh — but the poller already keeps the count fresh and the user
		// almost always wants to see the list, not re-trigger the fetch. Route
		// to the built-in SCM view focus command instead.
		this.changesItem.command = 'workbench.view.scm';
		this.changesItem.tooltip = 'BetterPSCM: Pending Changes (click to open SCM view)';

		// Update changes and branch on status poll
		this.disposables.push(
			provider.onDidChangeStatus(() => {
				this.updateChanges();
				this.updateBranchFromProvider();
			}),
		);

		// Update branch on external branch switch
		this.disposables.push(
			provider.onDidChangeBranch((branch) => {
				this.setBranchText(branch);
			}),
		);

		this.branchItem.show();
		this.changesItem.show();

		// Initial update
		this.update();
	}

	async update(): Promise<void> {
		await this.updateBranch();
		this.updateChanges();
	}

	private async updateBranch(): Promise<void> {
		try {
			const branch = await getCurrentBranch();
			this.setBranchText(branch);
		} catch (err) {
			this.setBranchText(undefined);
			logError('Failed to get current branch', err);
		}
	}

	private updateBranchFromProvider(): void {
		const branch = this.provider.getCurrentBranchName();
		if (branch !== undefined) {
			this.setBranchText(branch);
		}
	}

	private setBranchText(branch: string | undefined): void {
		if (branch) {
			this.branchItem.text = `$(source-control) ${branch}`;
		} else {
			this.branchItem.text = '$(source-control) BetterPSCM';
		}
	}

	private updateChanges(): void {
		const total = this.provider.getPendingCount();
		const staged = this.provider.getStagedCount();

		if (total === 0) {
			this.changesItem.text = '$(check) No changes';
		} else if (staged > 0) {
			this.changesItem.text = `$(git-commit) ${staged}/${total} staged`;
		} else {
			this.changesItem.text = `$(edit) ${total} change${total !== 1 ? 's' : ''}`;
		}
	}

	dispose(): void {
		this.branchItem.dispose();
		this.changesItem.dispose();
		for (const d of this.disposables) {
			d.dispose();
		}
	}
}
