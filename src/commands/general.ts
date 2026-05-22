import * as vscode from 'vscode';
import type { PlasticScmProvider } from '../scm/plasticScmProvider';
import type { NormalizedChange } from '../core/types';
import { COMMANDS } from '../constants';
import { buildPlasticUri, parsePlasticUri } from '../util/uri';
import { getWorkspaceGuid } from '../api/client';
import { log, logError } from '../util/logger';
import { showErrorWithOutputAction } from '../util/errorToast';
import { PLASTIC_URI_SCHEME } from '../constants';
import { DIFF_CHANGE_TYPES, BULK_OPERATION_THRESHOLD } from '../core/safety';
import { executeDestructiveRevert, classifyDestructiveFiles, AuditLogger } from '../core/destructiveOps';
import { openDiffEditor } from '../util/diffView';
import { getBackend } from '../core/backend';
import { getCurrentBranch } from '../core/workspace';

/**
 * Audit logger for revertChange — routes destructive-op audit events to the
 * Plastic SCM output channel. Mirrors `cleanStale.ts`'s adapter so the two
 * destructive code paths share the same audit shape.
 */
const extensionAuditLogger: AuditLogger = {
	log(action, details): void {
		if (details && Object.keys(details).length > 0) {
			log(`[audit] ${action} ${JSON.stringify(details)}`);
		} else {
			log(`[audit] ${action}`);
		}
	},
};

/** Maximum number of file paths shown inline in the confirmation dialog. */
const REVERT_PREVIEW_LIMIT = 10;
const REVERT_CRITICAL_PREVIEW_LIMIT = 5;
const REVERT_ACTION_LABEL = 'Revert';

export function registerGeneralCommands(
	context: vscode.ExtensionContext,
	provider: PlasticScmProvider,
): void {
	context.subscriptions.push(
		// Y4 (0.5.3): wrap manual refresh in withProgress so the user gets a
		// visible busy spinner instead of guessing whether their click landed.
		// The provider's _polling lock already serialises the actual fetch —
		// this just communicates that something is happening.
		vscode.commands.registerCommand(COMMANDS.refresh, async () => {
			await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.SourceControl,
					title: 'Refreshing Plastic SCM…',
					cancellable: false,
				},
				() => provider.refresh(),
			);
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.openFile, async (...args: unknown[]) => {
			const uri = resolveFileUri(args);
			if (!uri) {
				logError('openFile: could not resolve a file URI from arguments', args);
				return;
			}
			try {
				const doc = await vscode.workspace.openTextDocument(uri);
				await vscode.window.showTextDocument(doc, { preview: false });
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				logError(`openFile failed for ${uri.toString()} — ${msg}`, err);
				vscode.window.showErrorMessage(`Failed to open ${uri.fsPath}: ${msg}`);
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(
			COMMANDS.openChange,
			async (uriOrState: vscode.Uri | vscode.SourceControlResourceState, changeOrStates?: NormalizedChange | vscode.SourceControlResourceState[]) => {
				// Normalize: inline icon passes (ResourceState, ResourceState[]),
				// clicking file name passes (Uri, NormalizedChange) from command.arguments
				let uri: vscode.Uri;
				let change: NormalizedChange | undefined;

				if (uriOrState && typeof uriOrState === 'object' && 'resourceUri' in uriOrState) {
					// Called from inline icon — first arg is SourceControlResourceState
					const state = uriOrState as vscode.SourceControlResourceState;
					uri = state.resourceUri;
					// Extract change from the resource state's command arguments
					change = state.command?.arguments?.[1] as NormalizedChange | undefined;
				} else {
					uri = uriOrState as vscode.Uri;
					change = changeOrStates as NormalizedChange | undefined;
				}

				if (!uri) return;

				// Skip directories — can't open or diff them
				if (change?.dataType === 'Directory') return;

				try {
					if (!change || !DIFF_CHANGE_TYPES.has(change.changeType)) {
						await vscode.window.showTextDocument(uri);
						return;
					}

					const wsGuid = getWorkspaceGuid();
					// For moved files, fetch base content from the OLD path (sourcePath)
					const basePath = change.sourcePath ?? change.path;
					const revSpec = change.revisionGuid ?? `serverpath:/${basePath}`;
					const originalUri = buildPlasticUri(wsGuid, revSpec, basePath);

					const fileName = change.path.split('/').pop() ?? change.path;
					const oldName = change.sourcePath?.split('/').pop();
					const title = oldName && oldName !== fileName
						? `${oldName} → ${fileName} (Base ↔ Working)`
						: `${fileName} (Base ↔ Working)`;

					await openDiffEditor(originalUri, uri, title);
				} catch (err) {
					logError(`Failed to open change — ${err instanceof Error ? err.message : err}`, err);
					try {
						await vscode.window.showTextDocument(uri);
					} catch {
						// File may be binary or deleted
					}
				}
			},
		),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.revertChange, async (...resourceStates: vscode.SourceControlResourceState[]) => {
			// Resolve workspace-relative paths from the selection. VS Code's SCM
			// API passes resource states either as individual args (single-click)
			// or as an array (multi-select via Ctrl/Shift+click).
			const wsFolder = vscode.workspace.workspaceFolders?.[0];
			if (!wsFolder) {
				vscode.window.showWarningMessage('BetterPSCM: No workspace folder open.');
				return;
			}
			const paths: string[] = [];
			for (const arg of resourceStates) {
				const items = Array.isArray(arg) ? arg : [arg];
				for (const item of items) {
					if (item?.resourceUri) {
						paths.push(vscode.workspace.asRelativePath(item.resourceUri, false));
					}
				}
			}
			if (paths.length === 0) return;

			// Classify + show a destructive-action modal that mirrors cleanStale's
			// pattern — explicit count + scope + Unity-critical warning when present.
			const classification = classifyDestructiveFiles(paths);
			const preview = paths.slice(0, REVERT_PREVIEW_LIMIT).map(p => `  • ${p}`).join('\n');
			const more = paths.length > REVERT_PREVIEW_LIMIT
				? `\n  … and ${paths.length - REVERT_PREVIEW_LIMIT} more`
				: '';
			const bulkWarning = classification.requiresBulkConfirmation
				? `\n\n⚠ Bulk operation (> ${BULK_OPERATION_THRESHOLD} files).`
				: '';
			const criticalWarning = classification.criticalFiles.length > 0
				? `\n\n⚠ ${classification.criticalFiles.length} Unity-critical file(s) will be reverted: ` +
					classification.criticalFiles.slice(0, REVERT_CRITICAL_PREVIEW_LIMIT).join(', ') +
					(classification.criticalFiles.length > REVERT_CRITICAL_PREVIEW_LIMIT ? `, …` : '')
				: '';

			const answer = await vscode.window.showWarningMessage(
				`Revert ${paths.length} file(s)? Local changes will be discarded.${bulkWarning}${criticalWarning}\n\n${preview}${more}`,
				{ modal: true },
				REVERT_ACTION_LABEL,
			);
			if (answer !== REVERT_ACTION_LABEL) return;

			try {
				// Preserve change-type metadata for the backup manifest so an
				// eventual restore knows what kind of edit each file had.
				const changes = provider.getAllChanges();
				const pathSet = new Set(paths);
				const changeTypeByPath = new Map<string, string>();
				for (const c of changes) {
					if (pathSet.has(c.path)) changeTypeByPath.set(c.path, c.changeType);
				}

				const workspaceName = (await getCurrentBranch().catch(() => undefined)) || 'unknown-workspace';

				const revertResult = await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.SourceControl,
						title: `Reverting ${paths.length} file(s)...`,
						cancellable: false,
					},
					async () => executeDestructiveRevert({
						tool: 'revert',
						files: paths,
						backend: getBackend(),
						workspaceRoot: wsFolder.uri.fsPath,
						workspaceName,
						changeTypeByPath,
						audit: extensionAuditLogger,
					}),
				);

				await provider.refresh();

				const backupNote = revertResult.backupPath
					? `\n\nBackup: ${revertResult.backupPath}`
					: '';
				const reimportNote = revertResult.unityReimportWarning
					? `\n\n${revertResult.unityReimportWarning}`
					: '';
				vscode.window.showInformationMessage(
					`BetterPSCM: Reverted ${revertResult.reverted.length} file(s).${backupNote}${reimportNote}`,
				);
			} catch (err) {
				showErrorWithOutputAction(
					`BetterPSCM: Revert failed — ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);
}

/**
 * Resolve a file: URI from various command argument shapes:
 * - SourceControlResourceState (from SCM panel inline icons)
 * - SourceControlResourceState[] (multi-select from SCM panel)
 * - vscode.Uri (direct URI)
 * - TabInputTextDiff (from diff editor title bar)
 * - No args (fall back to active editor)
 */
function resolveFileUri(args: unknown[]): vscode.Uri | undefined {
	// Flatten: VS Code may pass array-of-arrays for multi-select
	const first = Array.isArray(args[0]) ? args[0][0] : args[0];

	// SourceControlResourceState — has resourceUri
	if (first && typeof first === 'object' && 'resourceUri' in first) {
		return (first as vscode.SourceControlResourceState).resourceUri;
	}

	// Direct vscode.Uri
	if (first && typeof first === 'object' && 'scheme' in first) {
		const uri = first as vscode.Uri;
		if (uri.scheme !== PLASTIC_URI_SCHEME) return uri;

		// plastic: URI — resolve to workspace file
		const parsed = parsePlasticUri(uri);
		if (!parsed) return undefined;
		const wsFolder = vscode.workspace.workspaceFolders?.[0];
		if (!wsFolder) return undefined;
		return vscode.Uri.joinPath(wsFolder.uri, parsed.filePath);
	}

	// No usable args — try diff editor tab, then active editor
	const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
	const tabInput = activeTab?.input;
	if (tabInput && typeof tabInput === 'object' && 'modified' in tabInput) {
		return (tabInput as vscode.TabInputTextDiff).modified;
	}

	return vscode.window.activeTextEditor?.document.uri;
}
