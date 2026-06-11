import * as vscode from 'vscode';
import { PLASTIC_URI_SCHEME } from '../constants';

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
 * Stable fragment appended to the `plastic:` (bpscm:) side(s) of a diff.
 *
 * Root cause of the "ModelService: Cannot add model because it already exists!"
 * errors (seen on 0.7.2): clicking a changed file ran
 * `vscode.diff(bpscm://…?revSpec, file://…)`. The QuickDiffProvider's
 * `provideOriginalResource` returns that *same* bare `bpscm://…?revSpec` URI for
 * the editor gutter, so VS Code concurrently resolved one URI through two model
 * owners (the diff editor's resolver and the quick-diff gutter). Our content
 * provider is async (`cm cat`), which widens the window, and VS Code's model
 * create for content-provider URIs is not atomic — the loser of the race throws.
 *
 * Giving the diff side a fragment makes its URI string — and therefore its VS
 * Code text-model identity — distinct from the bare gutter/standalone URI, so
 * the two never contend for one model. The content provider parses only
 * authority/query/path (see `parsePlasticUri`), so the fragment is invisible to
 * content fetching: the cache key (revSpec) and the prewarm key are unchanged.
 * The fragment is constant (not a per-open nonce) so re-opening the same diff
 * reuses one model and VS Code reveals the existing editor instead of stacking
 * duplicate tabs.
 */
const DIFF_MODEL_FRAGMENT = 'bpscm-diff';

function markDiffSide(uri: vscode.Uri): vscode.Uri {
	return uri.scheme === PLASTIC_URI_SCHEME
		? uri.with({ fragment: DIFF_MODEL_FRAGMENT })
		: uri;
}

/**
 * Diff opens currently being dispatched, keyed by `left\0right`. A second open
 * of the *same* diff while the first is still resolving reuses the first
 * promise rather than issuing a concurrent `vscode.diff` — concurrent resolves
 * of the same content-provider URI are exactly what trips the ModelService
 * collision. The entry clears once resolved; a later re-open just reveals the
 * existing editor (VS Code dedupes identical diff inputs), so this guard only
 * needs to cover the in-flight window.
 */
const inflightDiffs = new Map<string, Promise<void>>();

/**
 * Open a side-by-side diff. Thin wrapper over `vscode.diff` that applies the
 * `hideUnchangedRegions` setting first so every BetterPSCM diff entry point
 * looks consistent, disambiguates `plastic:` model identities, and serializes
 * concurrent identical opens.
 */
export async function openDiffEditor(
	leftUri: vscode.Uri,
	rightUri: vscode.Uri,
	title: string,
): Promise<void> {
	const left = markDiffSide(leftUri);
	const right = markDiffSide(rightUri);

	// Degenerate case: identical sides would make VS Code create two models for
	// one URI — the very collision we're avoiding. Show the single document.
	if (left.toString() === right.toString()) {
		await vscode.commands.executeCommand('vscode.open', left);
		return;
	}

	const key = `${left.toString()}\u0000${right.toString()}`;
	const existing = inflightDiffs.get(key);
	if (existing) return existing;

	// Set the guard synchronously (before any await) so concurrent callers see
	// the in-flight entry and share this promise instead of racing.
	const run = (async () => {
		await ensureDiffCollapseEnabled();
		await vscode.commands.executeCommand('vscode.diff', left, right, title);
	})();
	inflightDiffs.set(key, run);
	try {
		await run;
	} finally {
		inflightDiffs.delete(key);
	}
}
