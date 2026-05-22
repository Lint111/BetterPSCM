import * as vscode from 'vscode';
import { listLockRules, createLockRule, deleteLockRules, releaseLocks, listLocks } from '../core/workspace';
import { COMMANDS } from '../constants';
import { logError } from '../util/logger';
import { showErrorWithOutputAction } from '../util/errorToast';
import type { LockRuleInfo, LockInfo } from '../core/types';

export function registerLockCommands(context: vscode.ExtensionContext): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.listLockRules, async () => {
			try {
				const rules = await listLockRules();
				if (rules.length === 0) {
					vscode.window.showInformationMessage('No lock rules configured.');
					return;
				}

				const items = rules.map(r => ({
					label: r.name || r.rules,
					description: `Pattern: ${r.rules}`,
					detail: `Branch: ${r.targetBranch || 'all'}${r.excludedBranches.length ? ` (excludes: ${r.excludedBranches.join(', ')})` : ''}`,
				}));

				await vscode.window.showQuickPick(items, {
					title: 'Lock Rules',
					placeHolder: 'Current lock rules',
				});
			} catch (err) {
				showErrorWithOutputAction(
					`Failed to list lock rules: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),

		vscode.commands.registerCommand(COMMANDS.createLockRule, async () => {
			try {
				const name = await vscode.window.showInputBox({
					prompt: 'Lock rule name',
					placeHolder: 'Binary Assets Lock',
				});
				if (!name) return;

				const rules = await vscode.window.showInputBox({
					prompt: 'File pattern to lock (glob)',
					placeHolder: '*.psd, *.fbx, Assets/Art/**',
				});
				if (!rules) return;

				const targetBranch = await vscode.window.showInputBox({
					prompt: 'Target branch (leave empty for all branches)',
					placeHolder: '/main',
				});

				const rule: LockRuleInfo = {
					name,
					rules,
					targetBranch: targetBranch || '',
					excludedBranches: [],
					destinationBranches: [],
				};

				const created = await createLockRule(rule);
				vscode.window.showInformationMessage(`Lock rule "${created.name}" created for pattern "${created.rules}"`);
			} catch (err) {
				showErrorWithOutputAction(
					`Failed to create lock rule: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),

		vscode.commands.registerCommand(COMMANDS.deleteLockRules, async () => {
			try {
				// First read the current count so the dialog tells the user
				// what they're about to wipe (P10, 0.5.3 — destructive dialogs
				// need explicit count + scope to match cleanStale's template).
				let count: number | undefined;
				try {
					const rules = await listLockRules();
					count = rules.length;
				} catch {
					// If listing fails we still proceed — the dialog just
					// elides the count rather than blocking the operation.
				}

				const countText = count === undefined
					? 'all lock rules'
					: count === 0
						? 'all lock rules (none currently configured)'
						: `all ${count} lock rule${count === 1 ? '' : 's'}`;
				const confirm = await vscode.window.showWarningMessage(
					`Delete ${countText} for this organization?\n\n` +
					`Scope: every repository in the configured organization. Existing\n` +
					`locks become unenforced and currently-held locks need to be\n` +
					`released separately via "Release Locks".\n\n` +
					`This cannot be undone — there's no backup of lock rules.`,
					{ modal: true },
					'Delete All Rules',
				);
				if (confirm !== 'Delete All Rules') return;

				await deleteLockRules();
				vscode.window.showInformationMessage('All lock rules deleted.');
			} catch (err) {
				showErrorWithOutputAction(
					`Failed to delete lock rules: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),

		vscode.commands.registerCommand(COMMANDS.releaseLocks, async () => {
			try {
				// P5 (0.5.3): try to list active locks via `cm lock list` so the
				// user picks from a multi-select instead of typing IDs by hand.
				// listLocks() returns [] on parse failure / cm versions that
				// don't support listing — we fall back to the freeform prompt
				// in that case so this never regresses the prior UX.
				const itemIds = await selectLockItemIds();
				if (itemIds === undefined) return;
				if (itemIds.length === 0) {
					vscode.window.showWarningMessage('No valid item IDs provided.');
					return;
				}

				const mode = await vscode.window.showQuickPick(
					[
						{ label: 'Release', description: 'Release locks (items remain in workspace)' },
						{ label: 'Delete', description: 'Delete locks completely' },
					],
					{ placeHolder: 'How to handle the locks?' },
				);
				if (!mode) return;

				await releaseLocks(itemIds, mode.label as 'Delete' | 'Release');
				vscode.window.showInformationMessage(`${mode.label === 'Release' ? 'Released' : 'Deleted'} ${itemIds.length} lock(s).`);
			} catch (err) {
				showErrorWithOutputAction(
					`Failed to release locks: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);
}

/**
 * Resolve the item-ids the user wants to act on for "Release Locks".
 *
 * P5 (0.5.3): the old prompt was just a comma-separated freeform text input.
 * Now we try `backend.listLocks()` first and present a multi-select QuickPick
 * — when cm has the data, the user picks from real entries. Falls back to
 * the freeform prompt when listing fails or returns no rows so the command
 * still works on cm versions / setups where `cm lock list` isn't useful.
 *
 * Returns:
 *   - number[] when the user submitted IDs (may be empty if input was invalid)
 *   - undefined when the user cancelled
 */
async function selectLockItemIds(): Promise<number[] | undefined> {
	const locks = await listLocks().catch((err) => {
		logError('listLocks failed; falling back to manual ID entry', err);
		return [] as LockInfo[];
	});

	if (locks.length > 0) {
		const items = locks.map((l) => ({
			label: l.name || `Item ${l.itemId}`,
			description: `id:${l.itemId}${l.branch ? ` · ${l.branch}` : ''}`,
			detail: [l.owner || '(unknown owner)', l.date].filter(Boolean).join(' · '),
			itemId: l.itemId,
		}));
		const picked = await vscode.window.showQuickPick(items, {
			placeHolder: `Select lock(s) to release — ${locks.length} active`,
			canPickMany: true,
			matchOnDescription: true,
			matchOnDetail: true,
		});
		if (!picked) return undefined;
		return picked.map((p) => p.itemId);
	}

	const input = await vscode.window.showInputBox({
		prompt: 'Item IDs to unlock (comma-separated). Use `cm lock list` to discover IDs.',
		placeHolder: '123, 456',
	});
	if (input === undefined) return undefined;
	return input
		.split(',')
		.map((s) => parseInt(s.trim(), 10))
		.filter((n) => Number.isFinite(n) && n > 0);
}
