import * as vscode from 'vscode';
import { getBackend } from '../core/backend';
import { logError } from '../util/logger';
import { COMMANDS } from '../constants';
import type { MergeConflictInfo, PendingMergeStatus } from '../core/types';

/**
 * Kinds of rows the pending-merge tree renders. The contextValue mirrors
 * this so package.json menu `when` clauses can scope inline / context-menu
 * items to the right row type (e.g. only conflicts get "Diff vs Source").
 */
export type PendingMergeItemKind = 'conflict' | 'autoResolved' | 'untracked';

export interface PendingMergeItem {
	readonly path: string;
	readonly kind: PendingMergeItemKind;
	/** Present for conflict + autoResolved rows; absent for untracked rows. */
	readonly info?: MergeConflictInfo;
	/** Only meaningful for conflict rows — true when the merge engine left it for us. */
	readonly unresolved: boolean;
}

/**
 * Tree provider behind the conditional `bpscm.pendingMergeView` SCM view.
 *
 * The view is visible only while `getPendingMergeStatus()` returns either a
 * persisted record (`.plastic/bpscm/last-merge.json`) or untracked merge
 * files (cm-reported `fromMerge=true` paths with no record). The owning
 * extension sets the `bpscm.pendingMergeActive` context key after each
 * status poll — this provider doesn't manage visibility itself, it just
 * renders the rows.
 *
 * Refresh is event-driven (SCM provider's `onDidChangeStatus`); we never
 * background-poll on our own. That keeps the load on `cm` exactly where it
 * already is — one place, one cadence.
 */
export class PendingMergeTreeProvider implements vscode.TreeDataProvider<PendingMergeItem> {
	private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<void>();
	public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

	/** Last-fetched status. Held so commands can resolve revspecs without re-fetching. */
	private lastStatus: PendingMergeStatus | undefined;

	refresh(): void {
		this.onDidChangeTreeDataEmitter.fire();
	}

	getLastStatus(): PendingMergeStatus | undefined {
		return this.lastStatus;
	}

	getTreeItem(element: PendingMergeItem): vscode.TreeItem {
		const item = new vscode.TreeItem(element.path, vscode.TreeItemCollapsibleState.None);

		switch (element.kind) {
			case 'conflict': {
				item.iconPath = new vscode.ThemeIcon(
					'warning',
					new vscode.ThemeColor('list.warningForeground'),
				);
				item.description = describeConflict(element.info, /*unresolved*/ true);
				item.contextValue = 'pendingMerge.conflict';
				break;
			}
			case 'autoResolved': {
				item.iconPath = new vscode.ThemeIcon(
					'check',
					new vscode.ThemeColor('charts.green'),
				);
				item.description = describeConflict(element.info, /*unresolved*/ false);
				item.contextValue = 'pendingMerge.autoResolved';
				break;
			}
			case 'untracked': {
				item.iconPath = new vscode.ThemeIcon('question');
				item.description = 'merge-touched (no record)';
				item.contextValue = 'pendingMerge.untracked';
				break;
			}
		}

		item.tooltip = buildTooltip(element);

		// Single-click on a conflict / auto-resolved row pops the contributors
		// summary. Untracked rows have no info to show, so no command.
		if (element.kind !== 'untracked') {
			item.command = {
				command: COMMANDS.showMergeContributors,
				title: 'Show Merge Contributors',
				arguments: [element],
			};
		}
		return item;
	}

	async getChildren(element?: PendingMergeItem): Promise<PendingMergeItem[]> {
		if (element) return []; // flat list

		try {
			this.lastStatus = await getBackend().getPendingMergeStatus();
		} catch (err) {
			logError('PendingMergeTreeProvider: status fetch failed', err);
			this.lastStatus = undefined;
			return [];
		}

		const items: PendingMergeItem[] = [];
		const record = this.lastStatus.record;

		if (record) {
			for (const c of record.conflicts) {
				items.push({ path: c.path, kind: 'conflict', info: c, unresolved: true });
			}
			for (const c of record.autoResolved) {
				items.push({ path: c.path, kind: 'autoResolved', info: c, unresolved: false });
			}
		}

		if (!record && this.lastStatus.untrackedMergeFiles) {
			for (const path of this.lastStatus.untrackedMergeFiles) {
				items.push({ path, kind: 'untracked', unresolved: false });
			}
		}

		return items;
	}

	dispose(): void {
		this.onDidChangeTreeDataEmitter.dispose();
	}
}

/**
 * Compose the inline description for a conflict row. Surfaces the source-
 * vs-destination revspecs (cs:N form) plus the resolution direction so the
 * user can read the row without having to click into the contributors
 * modal for trivial cases.
 */
function describeConflict(info: MergeConflictInfo | undefined, unresolved: boolean): string {
	if (!info) return unresolved ? 'unresolved' : 'resolved';
	const direction = unresolved ? '' : ` · ${info.resolution}`;
	return `${info.srcRevSpec} → ${info.dstRevSpec}${direction}`;
}

function buildTooltip(element: PendingMergeItem): string {
	const lines: string[] = [element.path];
	switch (element.kind) {
		case 'conflict':
			lines.push('Status: ⚠ unresolved');
			break;
		case 'autoResolved':
			lines.push(`Status: auto-resolved (${element.info?.resolution ?? 'unknown'})`);
			break;
		case 'untracked':
			lines.push('Status: merge-touched, no record on disk');
			break;
	}
	if (element.info) {
		lines.push(`Source:      ${element.info.srcRevSpec}`);
		lines.push(`Destination: ${element.info.dstRevSpec}`);
		if (element.info.baseRevSpec) {
			lines.push(`Ancestor:    ${element.info.baseRevSpec}`);
		}
	}
	return lines.join('\n');
}
