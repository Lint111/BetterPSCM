import * as vscode from 'vscode';
import { createLabel, getCurrentChangesetId } from '../core/workspace';
import { COMMANDS } from '../constants';
import { logError } from '../util/logger';
import { showErrorWithOutputAction } from '../util/errorToast';

export function registerLabelCommands(context: vscode.ExtensionContext): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(COMMANDS.createLabel, async () => {
			try {
				const name = await vscode.window.showInputBox({
					prompt: 'Label name',
					placeHolder: 'v1.0.0',
				});
				if (!name) return;

				// Resolve workspace HEAD up front so we can pre-fill the input.
				// B3 (0.5.3): the v0.5 implementation silently defaulted to
				// changeset 0 when the user left this empty — labelling the
				// initial empty changeset instead of HEAD. We now resolve HEAD
				// from the workspace and prefill it as the default value.
				const head = await getCurrentChangesetId();
				const csInput = await vscode.window.showInputBox({
					prompt: 'Changeset ID to label',
					placeHolder: head ? `${head} (workspace HEAD)` : 'e.g. 123',
					value: head ? String(head) : '',
				});
				if (csInput === undefined) return;  // user cancelled

				let changesetId: number;
				if (csInput.trim() === '') {
					if (head === undefined) {
						vscode.window.showWarningMessage(
							'Could not resolve workspace HEAD — enter a changeset ID explicitly.',
						);
						return;
					}
					changesetId = head;
				} else {
					changesetId = parseInt(csInput, 10);
					if (!Number.isFinite(changesetId) || changesetId <= 0) {
						vscode.window.showWarningMessage('Invalid changeset ID — must be a positive integer.');
						return;
					}
				}

				const comment = await vscode.window.showInputBox({
					prompt: 'Label comment (optional)',
				});

				const label = await createLabel({
					name,
					changesetId,
					comment: comment || undefined,
				});

				vscode.window.showInformationMessage(`Label "${label.name}" created on cs:${changesetId}`);
			} catch (err) {
				showErrorWithOutputAction(
					`Failed to create label: ${err instanceof Error ? err.message : String(err)}`,
					err,
				);
			}
		}),
	);
}
