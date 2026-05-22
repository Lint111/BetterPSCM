import * as vscode from 'vscode';
import { COMMANDS, PLASTIC_URI_SCHEME } from '../constants';
import { getBackend } from '../core/backend';
import { getWorkspaceGuid } from '../api/client';
import { buildPlasticUri, parsePlasticUri } from '../util/uri';
import { logError } from '../util/logger';
import { showErrorWithOutputAction } from '../util/errorToast';
import { openDiffEditor } from '../util/diffView';
import type { WorkcopyDiffAgainst } from '../core/types';
import type { PendingMergeTreeProvider, PendingMergeItem } from '../views/pendingMergeTreeProvider';
import { resolveItemPath } from './pendingMerge';

/**
 * VS Code surface for `bpscm_workcopy_diff` (F17 / P7).
 *
 * Three flavors of "what does my workcopy look like vs ..." are interesting
 * after an auto-resolved merge:
 *
 *   - base       — what did I change locally? (same as built-in inline diff)
 *   - mergeSrc   — what src-side changes are NOT in my workcopy?
 *   - mergeDst   — what dst-side changes did the merge keep / drop?
 *
 * Without this command, only "base" is reachable from the IDE — the other
 * two were MCP-only after 0.5.2. P7 from docs/plans/2026-05-22-vscode-ux-audit.md.
 */
export function registerDiffAgainstCommands(
	context: vscode.ExtensionContext,
	tree: PendingMergeTreeProvider,
): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(
			COMMANDS.showDiffAgainst,
			async (arg?: unknown, fixedAgainst?: WorkcopyDiffAgainst) => {
				await showDiffAgainstHandler(arg, fixedAgainst, tree);
			},
		),
	);

	// Inline-icon shortcuts — same handler, but the `against` arg is pinned
	// so the user doesn't see a QuickPick when they clicked a specific side.
	context.subscriptions.push(
		vscode.commands.registerCommand(
			COMMANDS.diffAgainstMergeSrc,
			async (arg?: unknown) => showDiffAgainstHandler(arg, 'mergeSrc', tree),
		),
		vscode.commands.registerCommand(
			COMMANDS.diffAgainstMergeDst,
			async (arg?: unknown) => showDiffAgainstHandler(arg, 'mergeDst', tree),
		),
	);
}

async function showDiffAgainstHandler(
	arg: unknown,
	fixedAgainst: WorkcopyDiffAgainst | undefined,
	tree: PendingMergeTreeProvider,
): Promise<void> {
	const path = resolveDiffPath(arg);
	if (!path) {
		vscode.window.showWarningMessage('No file selected for diff.');
		return;
	}

	const status = tree.getLastStatus();
	const record = status?.record;
	const conflict = record?.conflicts.find((c) => c.path === path)
		?? record?.autoResolved.find((c) => c.path === path);

	let against: WorkcopyDiffAgainst | undefined = fixedAgainst;
	if (!against) {
		if (conflict) {
			const pick = await vscode.window.showQuickPick(
				[
					{ label: 'Base', description: 'workcopy vs base revision (default)', value: 'base' as const },
					{ label: 'Merge source', description: conflict.srcRevSpec, value: 'mergeSrc' as const },
					{ label: 'Merge destination', description: conflict.dstRevSpec, value: 'mergeDst' as const },
				],
				{ placeHolder: `Diff ${path} against...` },
			);
			if (!pick) return;
			against = pick.value;
		} else {
			against = 'base';
		}
	}

	// mergeSrc/mergeDst require a tracked pending merge for THIS path. Catching
	// the mismatch up front gives a clearer message than letting the backend
	// throw "path not tracked".
	if (against !== 'base' && !conflict) {
		vscode.window.showWarningMessage(
			`No pending-merge record for ${path}. Falling back to base.`,
		);
		against = 'base';
	}

	const wsFolder = vscode.workspace.workspaceFolders?.[0];
	if (!wsFolder) return;

	const workspaceUri = vscode.Uri.joinPath(wsFolder.uri, path);
	const wsGuid = getWorkspaceGuid();

	let leftUri: vscode.Uri;
	let titleSuffix: string;
	switch (against) {
		case 'mergeSrc':
			leftUri = buildPlasticUri(wsGuid, conflict!.srcRevSpec, path);
			titleSuffix = `Merge Source (${conflict!.srcRevSpec})`;
			break;
		case 'mergeDst':
			leftUri = buildPlasticUri(wsGuid, conflict!.dstRevSpec, path);
			titleSuffix = `Merge Destination (${conflict!.dstRevSpec})`;
			break;
		case 'base':
		default:
			leftUri = buildPlasticUri(wsGuid, `serverpath:/${path}`, path);
			titleSuffix = 'Base';
			break;
	}

	const fileName = path.split('/').pop() ?? path;
	const title = `${fileName} (${titleSuffix} ↔ Working)`;
	try {
		await openDiffEditor(leftUri, workspaceUri, title);
	} catch (err) {
		showErrorWithOutputAction(
			`Diff failed: ${err instanceof Error ? err.message : String(err)}`,
			err,
		);
	}
}

/**
 * Accept all the shapes VS Code can pass into a command:
 *   - PendingMergeItem (tree row)
 *   - SourceControlResourceState (SCM panel inline icon)
 *   - vscode.Uri (palette / editor title)
 *   - plain string path (programmatic)
 *
 * Returns a workspace-relative path, or undefined when nothing usable was
 * passed. The pending-merge record stores workspace-relative paths, so
 * everything funnels through asRelativePath().
 */
function resolveDiffPath(arg: unknown): string | undefined {
	if (!arg) {
		// Fall back to the active editor — supports palette invocation while
		// you have the file open. asRelativePath returns the path as-is when
		// the editor URI isn't inside the workspace.
		const active = vscode.window.activeTextEditor?.document.uri;
		if (active && active.scheme === 'file') {
			return vscode.workspace.asRelativePath(active, false);
		}
		return undefined;
	}

	// Tree-item shape — has .path. Trust pendingMerge.ts's resolveItemPath.
	const fromTree = resolveItemPath(arg);
	if (fromTree) return fromTree;

	// SourceControlResourceState — has .resourceUri.
	if (typeof arg === 'object' && arg && 'resourceUri' in arg) {
		const uri = (arg as vscode.SourceControlResourceState).resourceUri;
		return vscode.workspace.asRelativePath(uri, false);
	}

	// vscode.Uri — may be a workspace file or a plastic: URI from a diff editor.
	if (typeof arg === 'object' && arg && 'scheme' in (arg as { scheme?: unknown })) {
		const uri = arg as vscode.Uri;
		if (uri.scheme === PLASTIC_URI_SCHEME) {
			const parsed = parsePlasticUri(uri);
			return parsed?.filePath;
		}
		return vscode.workspace.asRelativePath(uri, false);
	}

	return undefined;
}
