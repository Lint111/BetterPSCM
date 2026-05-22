import * as vscode from 'vscode';
import { COMMANDS } from '../constants';
import { updateWorkspace } from '../core/workspace';
import { getBackend } from '../core/backend';
import { logError } from '../util/logger';
import { showErrorWithOutputAction } from '../util/errorToast';
import type { PlasticScmProvider } from '../scm/plasticScmProvider';

export function registerUpdateCommands(
	context: vscode.ExtensionContext,
	provider: PlasticScmProvider,
): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.update, async () => {
			try {
				await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: 'Updating workspace…',
						cancellable: false,
					},
					async (progress) => {
						// Y3 (0.5.3): feed per-file lines into the progress
						// reporter so the user sees the active path instead of
						// a bare spinner. cm doesn't expose a total up front, so
						// we count up rather than reporting a percentage.
						const result = await updateWorkspace((path, processed) => {
							progress.report({ message: `${processed} · ${shortPath(path)}` });
						});

						// Refresh BEFORE prompting so the SCM panel already
						// shows the conflict entries when the user clicks the
						// "View in SCM Panel" action below — otherwise the
						// panel can look empty until the next poll lands.
						await provider.refresh();

						if (result.conflicts.length > 0) {
							// P6 (0.5.3): the prior implementation dumped the
							// conflict paths into a plaintext document. With
							// the SCM panel now rendering CO/CP entries for
							// every conflict and the new Pending Merge view
							// (W3) showing the merge contributors, that
							// plaintext doc was strictly worse than focusing
							// the panels the user already has.
							await offerConflictNavigation(result.conflicts);
						} else {
							vscode.window.showInformationMessage(
								`Workspace updated (${result.updatedFiles} file(s)).`,
							);
						}
					},
				);
			} catch (err) {
				showErrorWithOutputAction(
					`Failed to update workspace: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);
}

/**
 * Surface a post-update conflict warning with actionable navigation buttons.
 *
 * The SCM panel always renders the conflict entries (CO/CP) — so "View in SCM
 * Panel" is the most useful default. When a pending-merge record exists for
 * the same workspace (W3 view), also offer "View Pending Merge" so the user
 * can drill into the auto-resolved / unresolved contributor list.
 */
/**
 * Truncate a path for the progress message so a deep nested file doesn't
 * blow out the notification width. Keeps the file's name + the immediate
 * parent directory for context. Y3 (0.5.3).
 */
function shortPath(path: string): string {
	const normalized = path.replace(/\\/g, '/');
	const parts = normalized.split('/').filter(Boolean);
	if (parts.length <= 2) return normalized;
	return `…/${parts.slice(-2).join('/')}`;
}

async function offerConflictNavigation(conflicts: string[]): Promise<void> {
	const actions: string[] = ['View in SCM Panel'];

	// Detect if there's also a pending-merge record to surface. We do this
	// best-effort — a backend that doesn't support getPendingMergeStatus
	// (RestBackend isn't expected here, but be defensive) just skips the
	// second button.
	let hasPendingMerge = false;
	try {
		const status = await getBackend().getPendingMergeStatus();
		hasPendingMerge = !!status.record || (status.untrackedMergeFiles?.length ?? 0) > 0;
	} catch {
		hasPendingMerge = false;
	}
	if (hasPendingMerge) actions.push('View Pending Merge');

	const msg = `Workspace updated with ${conflicts.length} conflict(s). Resolve them before continuing.`;
	const choice = await vscode.window.showWarningMessage(msg, ...actions);

	if (choice === 'View in SCM Panel') {
		await vscode.commands.executeCommand('workbench.view.scm');
	} else if (choice === 'View Pending Merge') {
		await vscode.commands.executeCommand('bpscm.pendingMergeView.focus');
	}
}
