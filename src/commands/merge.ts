import * as vscode from 'vscode';
import { listBranches, getCurrentBranch, checkMergeAllowed, executeMerge } from '../core/workspace';
import { COMMANDS } from '../constants';
import { logError } from '../util/logger';
import { showErrorWithOutputAction } from '../util/errorToast';
import type { PlasticScmProvider } from '../scm/plasticScmProvider';

export function registerMergeCommands(
	context: vscode.ExtensionContext,
	provider: PlasticScmProvider,
): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.mergeTo, async () => {
			try {
				const [branches, current] = await Promise.all([
					listBranches(),
					getCurrentBranch(),
				]);

				if (!current) {
					vscode.window.showWarningMessage('Cannot determine current branch');
					return;
				}

				// Pick source branch (default: current)
				const sourceItems = branches.map(b => ({
					label: b.name,
					description: b.name === current ? '(current)' : b.owner,
				}));

				const sourcePick = await vscode.window.showQuickPick(sourceItems, {
					placeHolder: 'Source branch to merge FROM',
				});
				if (!sourcePick) return;

				// Pick target branch (exclude source)
				const targetItems = branches
					.filter(b => b.name !== sourcePick.label)
					.map(b => ({
						label: b.name,
						description: b.name === current ? '(current)' : b.owner,
					}));

				const targetPick = await vscode.window.showQuickPick(targetItems, {
					placeHolder: 'Target branch to merge INTO',
				});
				if (!targetPick) return;

				// Check merge feasibility
				const report = await vscode.window.withProgress({
					location: vscode.ProgressLocation.Notification,
					title: 'Checking merge...',
					cancellable: false,
				}, () => checkMergeAllowed(sourcePick.label, targetPick.label));

				if (!report.canMerge) {
					const msg = report.conflicts.length > 0
						? `Merge has ${report.conflicts.length} conflict(s):\n${report.conflicts.slice(0, 5).map(c => c.path).join('\n')}`
						: report.message ?? 'Merge is not allowed';
					const proceed = await vscode.window.showWarningMessage(
						msg,
						{ modal: true },
						'Merge Anyway',
					);
					if (proceed !== 'Merge Anyway') return;
				}

				// Optional merge comment
				const comment = await vscode.window.showInputBox({
					prompt: 'Merge comment (optional)',
					placeHolder: `Merge ${sourcePick.label} → ${targetPick.label}`,
				});

				// Execute merge
				const result = await vscode.window.withProgress({
					location: vscode.ProgressLocation.Notification,
					title: `Merging ${sourcePick.label} → ${targetPick.label}...`,
					cancellable: false,
				}, () => executeMerge(
					sourcePick.label,
					targetPick.label,
					comment || `Merge ${sourcePick.label} → ${targetPick.label}`,
				));

				// W3 (0.5.3): nudge the user toward the new Pending Merges view
				// whenever the merge touched conflicts (resolved or not). The
				// view is now the IDE's single source of truth for "what did
				// the merge actually do" — matching what bpscm_list_pending_merges
				// already surfaces to MCP callers.
				const viewAction = 'View Pending Merge';
				const showViewIfClicked = async (selected: string | undefined) => {
					if (selected === viewAction) {
						await vscode.commands.executeCommand('bpscm.pendingMergeView.focus');
					}
				};

				if (result.conflicts.length > 0) {
					const choice = await vscode.window.showWarningMessage(
						`Merge completed with ${result.conflicts.length} unresolved conflict(s). Resolve them manually.`,
						viewAction,
					);
					await showViewIfClicked(choice);
				} else {
					const autoResolvedNote = result.autoResolved.length > 0
						? ` (${result.autoResolved.length} conflict(s) auto-resolved)`
						: '';
					const summary = `Merged ${sourcePick.label} → ${targetPick.label}` +
						(result.changesetId ? ` (cs:${result.changesetId})` : '') +
						autoResolvedNote;
					if (result.autoResolved.length > 0) {
						const choice = await vscode.window.showInformationMessage(summary, viewAction);
						await showViewIfClicked(choice);
					} else {
						vscode.window.showInformationMessage(summary);
					}
				}

				// 0.5.2: surface F7 Unity-reimport + F13 protectedPaths warnings
				// that backend.executeMerge now attaches to MergeResult so the
				// VS Code experience matches the MCP one.
				if (result.unityReimportWarning) {
					vscode.window.showWarningMessage(result.unityReimportWarning);
				}
				if (result.protectedPathsViolations && result.protectedPathsViolations.length > 0) {
					const first = result.protectedPathsViolations.slice(0, 5).join(', ');
					const more = result.protectedPathsViolations.length > 5
						? ` (+${result.protectedPathsViolations.length - 5} more)`
						: '';
					vscode.window.showWarningMessage(
						`Merge touched protected path(s): ${first}${more}`,
					);
				}

				// F24 (D3, 0.7.0): when keepSource/Destination dropped real
				// content, raise it explicitly — "auto-resolved" hides the
				// wholesale-take behavior in the toast. View Pending Merge
				// is right next door, so the user can drill into each file
				// with Diff vs Source / Diff vs Destination immediately.
				if (result.discardedSideWarning) {
					const viewAction = 'View Pending Merge';
					const choice = await vscode.window.showWarningMessage(
						result.discardedSideWarning,
						viewAction,
					);
					if (choice === viewAction) {
						await vscode.commands.executeCommand('bpscm.pendingMergeView.focus');
					}
				}

				// D1 / F23 (0.7.0): when the post-merge workspace-base advance
				// failed, the next checkin will throw MERGE_NEEDED. Surface a
				// dedicated warning with a "Show Recovery" button so the user
				// can read the canonical recovery (GUI "Update Workspace") or
				// the cm command equivalent. Other workspaceState values are
				// either silent (`advanced`, `not-applicable`) or
				// non-actionable (`unknown`).
				if (result.workspaceState === 'hybrid-needs-update' && result.workspaceStateWarning) {
					const recoveryAction = 'Show Recovery';
					const choice = await vscode.window.showWarningMessage(
						result.workspaceStateWarning,
						recoveryAction,
					);
					if (choice === recoveryAction) {
						const doc = await vscode.workspace.openTextDocument({
							content:
								'Workspace base did not advance after merge\n' +
								'==========================================\n\n' +
								`${result.workspaceStateWarning}\n\n` +
								'Recovery options:\n\n' +
								'1. Plastic GUI → right-click workspace → "Update Workspace" / "Switch workspace to HEAD".\n' +
								`2. Shell:  cm update . --changeset=${result.changesetId}\n` +
								'   (run from the workspace root)\n\n' +
								'Why this happens:\n' +
								'cm merge creates the merge changeset on the branch, but does NOT advance\n' +
								"the workspace's configured changeset on its own. The wrapper tried `cm\n" +
								'update . --machinereadable` and then `cm update . -c=<cs>` automatically;\n' +
								'both returned cleanly without advancing the base. The Plastic GUI uses\n' +
								"a different mechanism (selector rewrite) that's the canonical recovery.\n",
							language: 'plaintext',
						});
						await vscode.window.showTextDocument(doc, { preview: true });
					}
				}

				await provider.refresh();
			} catch (err) {
				showErrorWithOutputAction(
					`Merge failed: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);
}
