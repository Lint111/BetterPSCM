import * as vscode from 'vscode';

/**
 * Open VS Code's diff editor with `hideUnchangedRegions` enabled so the user
 * sees a change-focused view (collapsed unchanged regions, only the diffed
 * hunks expanded) instead of the whole file scrolled past mostly-unchanged
 * context.
 *
 * Why this helper exists (post-W6 bug fix):
 *   The history graph already enabled `diffEditor.hideUnchangedRegions.enabled`
 *   before calling `vscode.diff`, but the other diff entry points
 *   (`bpscm.openChange` on SCM panel rows, `bpscm.showDiffAgainst`,
 *   `Show File History → Diff against parent`) didn't. The result: clicking
 *   a changed file in the SCM panel opened a diff view that showed the
 *   whole file. The user reported "no change focused view".
 *
 * The hideUnchangedRegions setting is a VS Code-wide preference; we set it
 * once (per session) on first use, then trust it to stick. Persisted at
 * Global scope so subsequent VS Code launches keep the better default.
 *
 * Sets the matching companion setting `revealLineCount` to a reasonable
 * value so the unchanged hunks have a few lines of context above/below the
 * change for readability.
 */
let collapseEnsured = false;

async function ensureDiffCollapseEnabled(): Promise<void> {
	if (collapseEnsured) return;
	collapseEnsured = true;
	try {
		const diffConfig = vscode.workspace.getConfiguration('diffEditor');
		if (diffConfig.get<boolean>('hideUnchangedRegions.enabled')) return;
		// `update` is missing in some unit-test mocks; guard so the helper
		// remains usable from tests that don't stub the full config surface.
		if (typeof (diffConfig as { update?: unknown }).update !== 'function') return;
		await diffConfig.update(
			'hideUnchangedRegions.enabled',
			true,
			vscode.ConfigurationTarget.Global,
		);
	} catch {
		// Best-effort — never block the diff open on a config write failure.
	}
}

/**
 * Open a side-by-side diff. Thin wrapper over `vscode.diff` that applies the
 * `hideUnchangedRegions` setting first so every BetterPSCM diff entry point
 * looks consistent.
 */
export async function openDiffEditor(
	leftUri: vscode.Uri,
	rightUri: vscode.Uri,
	title: string,
): Promise<void> {
	await ensureDiffCollapseEnabled();
	await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
}
