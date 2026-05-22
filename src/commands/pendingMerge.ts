import * as vscode from 'vscode';
import { COMMANDS } from '../constants';
import { getBackend } from '../core/backend';
import { logError } from '../util/logger';
import { showErrorWithOutputAction } from '../util/errorToast';
import type { PlasticScmProvider } from '../scm/plasticScmProvider';
import type { PendingMergeTreeProvider, PendingMergeItem } from '../views/pendingMergeTreeProvider';

/**
 * VS Code surface for the persisted pending-merge record. Mirrors the MCP
 * tools (bpscm_list_pending_merges / bpscm_get_merge_contributors /
 * bpscm_abort_merge) introduced in 0.5.0 — without these, the IDE was the
 * only consumer of cm that couldn't see or unwind a merge after the fact.
 */
export function registerPendingMergeCommands(
	context: vscode.ExtensionContext,
	provider: PlasticScmProvider,
	tree: PendingMergeTreeProvider,
): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.refreshPendingMerge, () => tree.refresh()),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.abortPendingMerge, async () => {
			// Destructive: creates a subtractive-merge changeset. We require
			// modal confirmation here because the tree's title-bar action is
			// one click away from a real revert.
			const proceed = await vscode.window.showWarningMessage(
				'Abort the most recent merge?\n\n' +
				'A subtractive-merge changeset will be created to undo it. ' +
				'The original merge stays in history. A backup is written to ' +
				'.plastic/bpscm/backups/ for recovery via "Restore Backup".',
				{ modal: true },
				'Abort Merge',
			);
			if (proceed !== 'Abort Merge') return;

			try {
				const result = await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: 'Aborting merge…',
						cancellable: false,
					},
					() => getBackend().abortMerge(),
				);
				await provider.refresh();
				tree.refresh();

				const parts: string[] = [];
				if (result.revertingChangesetId > 0) {
					parts.push(`subtractive cs:${result.revertingChangesetId}`);
				}
				if (result.mergedPathsRestored.length > 0) {
					parts.push(`${result.mergedPathsRestored.length} file(s) restored`);
				}
				if (result.backupDir) parts.push(`backup: ${result.backupDir}`);
				const summary = parts.length > 0 ? ` (${parts.join(' · ')})` : '';
				vscode.window.showInformationMessage(`Merge aborted.${summary}`);
			} catch (err) {
				showErrorWithOutputAction(
					`Abort merge failed: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.clearUncommittedMerge, async () => {
			// D2 / F18 — counterpart to abortPendingMerge for the
			// UNCOMMITTED case. Two-phase: preview first (no destructive
			// action), then modal-confirm before running cm unco.
			let preview;
			try {
				preview = await getBackend().clearUncommittedMerge({ confirm_bulk: false });
			} catch (err) {
				showErrorWithOutputAction(
					`Clear uncommitted merge preview failed: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
				return;
			}

			if (!preview.previewOnly && !preview.cleared) {
				// Backend reported nothing to clear.
				vscode.window.showInformationMessage(preview.note);
				return;
			}

			const sampleList = preview.samplePaths.length > 0
				? '\n\n  • ' + preview.samplePaths.join('\n  • ') +
					(preview.revertedCount > preview.samplePaths.length
						? `\n  … and ${preview.revertedCount - preview.samplePaths.length} more`
						: '')
				: '';
			const proceed = await vscode.window.showWarningMessage(
				`Clear uncommitted merge by running cm unco . -a --dependencies?\n\n` +
				`This will revert ${preview.revertedCount} file(s) in the workspace and ` +
				`drop ${preview.hadRecord ? '' : 'no '}tracking record.${sampleList}\n\n` +
				`This cannot be undone — only run when you're sure you want to throw away ` +
				`the in-flight merge state. Use Abort Merge instead if a merge changeset already committed.`,
				{ modal: true },
				'Clear Uncommitted Merge',
			);
			if (proceed !== 'Clear Uncommitted Merge') return;

			try {
				const result = await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: 'Clearing uncommitted merge…',
						cancellable: false,
					},
					() => getBackend().clearUncommittedMerge({ confirm_bulk: true }),
				);
				await provider.refresh();
				tree.refresh();
				vscode.window.showInformationMessage(result.note);
			} catch (err) {
				showErrorWithOutputAction(
					`Clear uncommitted merge failed: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.clearPendingMerge, async () => {
			// Non-destructive: only removes the .plastic/bpscm/last-merge.json
			// tracking file. Useful when the record is stale (e.g. checkin
			// landed but cleanup didn't fire). Confirm anyway so the user
			// isn't surprised when the view disappears.
			const proceed = await vscode.window.showWarningMessage(
				'Clear the pending-merge record?\n\n' +
				'This only deletes the tracking file (.plastic/bpscm/last-merge.json). ' +
				'Workspace files are untouched.',
				{ modal: true },
				'Clear Record',
			);
			if (proceed !== 'Clear Record') return;

			try {
				await getBackend().clearPendingMerge();
				tree.refresh();
				vscode.window.showInformationMessage('Pending-merge record cleared.');
			} catch (err) {
				showErrorWithOutputAction(
					`Clear pending merge failed: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(
			COMMANDS.showMergeContributors,
			async (arg: PendingMergeItem | { path: string } | undefined) => {
				const path = resolveItemPath(arg);
				if (!path) {
					vscode.window.showWarningMessage('No merge-touched file selected.');
					return;
				}
				try {
					const contributors = await getBackend().getMergeContributors(path);
					const status = contributors.pending ? '⚠ unresolved' : `auto-resolved (${contributors.resolution})`;
					const ancestor = contributors.baseRevSpec ? `\nAncestor:    ${contributors.baseRevSpec}` : '';
					await vscode.window.showInformationMessage(
						`${contributors.path}\n\nStatus: ${status}\n` +
						`Source:      ${contributors.srcRevSpec}\n` +
						`Destination: ${contributors.dstRevSpec}${ancestor}`,
						{ modal: true },
					);
				} catch (err) {
					showErrorWithOutputAction(
						`Show contributors failed: ${err instanceof Error ? err.message : String(err)}`,
						err,
					);
				}
			},
		),
	);
}

/**
 * Normalise the various shapes the showMergeContributors / diff commands
 * can be invoked with — tree-item, plain path, or undefined (palette).
 *
 * Returns undefined when no path can be derived; the caller is responsible
 * for warning the user.
 */
export function resolveItemPath(arg: unknown): string | undefined {
	if (!arg) return undefined;
	if (typeof arg === 'string') return arg;
	if (typeof arg === 'object' && 'path' in (arg as Record<string, unknown>)) {
		const path = (arg as { path: unknown }).path;
		return typeof path === 'string' ? path : undefined;
	}
	return undefined;
}
