import * as vscode from 'vscode';
import { getFileHistory, getBlame } from '../core/workspace';
import { COMMANDS } from '../constants';
import { logError } from '../util/logger';
import { showErrorWithOutputAction } from '../util/errorToast';
import { buildPlasticUri } from '../util/uri';
import { getWorkspaceGuid } from '../api/client';
import { openDiffEditor } from '../util/diffView';
import type { FileHistoryEntry } from '../core/types';

export function registerHistoryCommands(context: vscode.ExtensionContext): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.showFileHistory, async (uri?: vscode.Uri) => {
			try {
				const fileUri = uri ?? vscode.window.activeTextEditor?.document.uri;
				if (!fileUri) {
					vscode.window.showWarningMessage('No file selected');
					return;
				}

				const wsFolder = vscode.workspace.workspaceFolders?.[0];
				if (!wsFolder) return;

				const relativePath = vscode.workspace.asRelativePath(fileUri, false);
				const entries = await getFileHistory(relativePath);

				if (entries.length === 0) {
					vscode.window.showInformationMessage('No history found for this file.');
					return;
				}

				const items = entries.map((e, idx) => ({
					label: `cs:${e.changesetId}`,
					description: `${e.owner} — ${e.branch}`,
					detail: e.comment || '(no comment)',
					entry: e,
					// Parent within the history list is the next-older entry.
					// Entries are returned newest-first; index+1 is the parent.
					// undefined for the oldest revision (no parent in this list).
					parent: entries[idx + 1] as FileHistoryEntry | undefined,
				}));

				const picked = await vscode.window.showQuickPick(items, {
					placeHolder: `History for ${relativePath} (${entries.length} revisions)`,
				});

				if (!picked) return;

				// P3 (0.5.3): the prior implementation showed an info toast and
				// stopped here. Now we follow up with a QuickPick of actions
				// the user actually wants to do with a picked revision — diff
				// vs parent, open the revision, jump to the graph, copy the id.
				await showHistoryFollowUp(relativePath, picked.entry, picked.parent);
			} catch (err) {
				showErrorWithOutputAction(
					`Failed to get file history: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.annotateFile, async (uri?: vscode.Uri) => {
			try {
				const fileUri = uri ?? vscode.window.activeTextEditor?.document.uri;
				if (!fileUri) {
					vscode.window.showWarningMessage('No file selected');
					return;
				}

				const relativePath = vscode.workspace.asRelativePath(fileUri, false);

				await vscode.window.withProgress({
					location: vscode.ProgressLocation.Notification,
					title: 'Loading blame annotations...',
					cancellable: false,
				}, async () => {
					const lines = await getBlame(relativePath);

					if (lines.length === 0) {
						vscode.window.showInformationMessage('No blame data found for this file.');
						return;
					}

					// Show blame in a virtual document
					const content = lines.map(l =>
						`${String(l.lineNumber).padStart(5)} | cs:${String(l.changesetId).padStart(5)} | ${l.author.padEnd(20).substring(0, 20)} | ${l.date.padEnd(10).substring(0, 10)} | ${l.content}`,
					).join('\n');

					const doc = await vscode.workspace.openTextDocument({
						content,
						language: 'plaintext',
					});
					await vscode.window.showTextDocument(doc, { preview: true });
				});
			} catch (err) {
				showErrorWithOutputAction(
					`Failed to annotate file: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);
}

/**
 * Follow-up QuickPick after the user picks a revision from `Show File History`.
 *
 * Pre-0.5.3, the command would show a one-line info toast and exit. P3 of
 * docs/plans/2026-05-22-vscode-ux-audit.md called this out as a dead-end
 * flow — the user picked a revision they wanted to DO something with, not
 * just identify. Each option here maps to an existing capability:
 *
 *   - Diff vs parent      → `vscode.diff` between the picked revision and
 *                           the next-older entry's revspec (when one exists).
 *   - Open this revision  → plastic: URI with revid:N → PlasticContentProvider
 *                           resolves the bytes via `cm cat`.
 *   - Open in History Graph → focus the graph view; followActiveFile filters it.
 *   - Copy changeset ID   → `vscode.env.clipboard.writeText('cs:N')`.
 */
async function showHistoryFollowUp(
	relativePath: string,
	picked: FileHistoryEntry,
	parent: FileHistoryEntry | undefined,
): Promise<void> {
	type Action = 'diff' | 'open' | 'graph' | 'copy';
	const items: Array<vscode.QuickPickItem & { action: Action }> = [
		{
			label: '$(git-compare) Diff against parent',
			description: parent ? `cs:${parent.changesetId} ↔ cs:${picked.changesetId}` : 'no parent in history',
			action: 'diff',
		},
		{
			label: '$(go-to-file) Open this revision',
			description: `cs:${picked.changesetId}`,
			action: 'open',
		},
		{
			label: '$(git-commit) Open in History Graph',
			description: 'jump to graph view filtered to this file',
			action: 'graph',
		},
		{
			label: '$(clippy) Copy changeset ID',
			description: `cs:${picked.changesetId}`,
			action: 'copy',
		},
	];
	const action = await vscode.window.showQuickPick(items, {
		placeHolder: `What next for ${relativePath} @ cs:${picked.changesetId}?`,
	});
	if (!action) return;

	const wsGuid = getWorkspaceGuid();

	switch (action.action) {
		case 'diff': {
			if (!parent) {
				vscode.window.showInformationMessage(
					'No parent revision in this file\'s history to diff against.',
				);
				return;
			}
			const pickedUri = buildPlasticUri(wsGuid, `revid:${picked.revisionId}`, relativePath);
			const parentUri = buildPlasticUri(wsGuid, `revid:${parent.revisionId}`, relativePath);
			const fileName = relativePath.split('/').pop() ?? relativePath;
			await openDiffEditor(
				parentUri,
				pickedUri,
				`${fileName} (cs:${parent.changesetId} ↔ cs:${picked.changesetId})`,
			);
			return;
		}
		case 'open': {
			const uri = buildPlasticUri(wsGuid, `revid:${picked.revisionId}`, relativePath);
			const doc = await vscode.workspace.openTextDocument(uri);
			await vscode.window.showTextDocument(doc, { preview: true });
			return;
		}
		case 'graph': {
			// Open the underlying file first so the graph's follow-active-editor
			// auto-filter targets the right path. Then focus the graph view.
			const wsFolder = vscode.workspace.workspaceFolders?.[0];
			if (wsFolder) {
				try {
					const fileUri = vscode.Uri.joinPath(wsFolder.uri, relativePath);
					await vscode.window.showTextDocument(fileUri, { preview: false });
				} catch {
					// Path may not exist on disk (deleted file). Focus the graph anyway.
				}
			}
			await vscode.commands.executeCommand('bpscm.historyGraphView.focus');
			return;
		}
		case 'copy': {
			await vscode.env.clipboard.writeText(`cs:${picked.changesetId}`);
			vscode.window.showInformationMessage(`Copied cs:${picked.changesetId} to clipboard.`);
			return;
		}
	}
}
