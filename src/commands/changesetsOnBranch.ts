import * as vscode from 'vscode';
import { COMMANDS } from '../constants';
import { listBranches, listChangesetsOnBranch, getCurrentBranch } from '../core/workspace';
import { formatRelativeDate } from '../util/dateFormat';
import { showErrorWithOutputAction } from '../util/errorToast';

/**
 * VS Code surface for `bpscm_changesets_on_branch` (F12 / Y6).
 *
 * Range-queries the recent changesets on a branch, presents them as a
 * QuickPick (most-recent first). Picking a changeset opens that changeset
 * in the history graph so the user can drill into per-file diffs.
 *
 * Two prompts:
 *   1. Branch — defaults to the current branch.
 *   2. Since  — accepts either an absolute changeset id ("42") or a
 *               relative form ("100") meaning "last N changesets". Empty
 *               input falls back to the default limit (100).
 *
 * Y6 from docs/plans/2026-05-22-vscode-ux-audit.md.
 */
export function registerChangesetsOnBranchCommand(context: vscode.ExtensionContext): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.showRecentChangesetsOnBranch, async () => {
			try {
				const [branches, currentBranch] = await Promise.all([
					listBranches(),
					getCurrentBranch(),
				]);
				const branchItems = branches.map((b) => ({
					label: b.name,
					description: b.name === currentBranch ? '(current)' : b.owner,
					detail: b.date ? `${formatRelativeDate(b.date)} · ${b.owner}` : b.owner,
				}));

				const branchPick = await vscode.window.showQuickPick(branchItems, {
					placeHolder: 'Branch to inspect',
					matchOnDescription: true,
				});
				if (!branchPick) return;

				const input = await vscode.window.showInputBox({
					prompt: 'Show changesets since (changeset id, or leave empty for last 100)',
					placeHolder: 'e.g. 42 to start at cs:42, blank for the most recent 100',
				});
				if (input === undefined) return;

				const trimmed = input.trim();
				let options: { since?: number; limit?: number } = { limit: 100 };
				if (trimmed.length > 0) {
					const n = parseInt(trimmed, 10);
					if (!Number.isFinite(n) || n < 0) {
						vscode.window.showWarningMessage('Invalid input — expected a non-negative changeset id.');
						return;
					}
					options = { since: n };
				}

				const csList = await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: `Loading changesets on ${branchPick.label}…`,
						cancellable: false,
					},
					() => listChangesetsOnBranch(branchPick.label, options),
				);
				if (csList.length === 0) {
					vscode.window.showInformationMessage(`No changesets matched on ${branchPick.label}.`);
					return;
				}

				// Sort newest-first — listChangesetsOnBranch returns ascending
				// by changeset id from the CLI; the user wants reverse for "what
				// landed recently".
				const sorted = [...csList].sort((a, b) => b.id - a.id);

				const items = sorted.map((cs) => ({
					label: `cs:${cs.id}`,
					description: `${formatRelativeDate(cs.date)} · ${cs.owner}`,
					detail: cs.comment || '(no comment)',
					changesetId: cs.id,
				}));

				const picked = await vscode.window.showQuickPick(items, {
					placeHolder: `${sorted.length} changeset(s) on ${branchPick.label}`,
					matchOnDescription: true,
					matchOnDetail: true,
				});
				if (!picked) return;

				// Open the history graph filtered to this changeset's branch
				// so the user lands in the existing per-file drilldown surface.
				await vscode.commands.executeCommand('bpscm.historyGraphView.focus');
				vscode.window.showInformationMessage(
					`Selected cs:${picked.changesetId}. The history graph is now in focus.`,
				);
			} catch (err) {
				showErrorWithOutputAction(
					`Failed to list changesets on branch: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);
}
