# VS Code Extension UX Audit — Plan

**Source:** 2026-05-22 audit of the VS Code extension surface after the 0.5.2 MCP wave.
The MCP server gained substantial new capability across 0.5.0–0.5.2 (headless guard,
merge correctness, conflict surface, workcopy diff with src/dst comparison, branch
filters, range queries, protectedPaths). Much of that did NOT reach the extension's
UI — either because the wiring was MCP-only, the VS Code command was a stub, or the
flow was implemented in a way that's correct-but-clunky. This plan captures every gap
worth fixing, ordered by severity.

**Severity rubric:**
- 🔴 **broken / load-bearing-stub** — command does nothing or actively wrong
- 🟠 **paper-cut** — works but clunky, confusing, or inconsistent
- 🟡 **polish** — would noticeably elevate the experience

---

## Dispatch order

| Wave | Items | Rationale |
|---|---|---|
| **W1** | B1, B3 | Active correctness bugs, small surface |
| **W2** | B2, P2 | "Branch explorer" feature is dead code that the README advertises |
| **W3** | P1, P7 | 0.5.0–0.5.2 conflict surface + workcopy-diff aren't reachable from the UI |
| **W4** | P5, P3, P6 | Common flows that are demonstrably unusable today |
| **W5** | P9–P12, Y2, Y6 | Same-day polish wins |
| **W6** | Y1, Y3, Y4, Y5 | Pure delight, opportunistic |

Each wave gets a separate commit. W1 lands first.

---

## 🔴 Broken (W1)

### B1 — `bpscm.revertChange` is a no-op stub

**Where:** `src/commands/general.ts:119`

**Today:**
```ts
if (answer !== 'Revert') return;
vscode.window.showInformationMessage('Revert will be implemented in a future update.');
```

Right-click → Revert Change on any SCM panel row shows the warning + confirms, then displays a toast and exits. The `executeDestructiveRevert` shared layer (used by `bpscm.cleanStale` and `bpscm_undo_checkout`) is already in `src/core/destructiveOps.ts`. Same code path, same safety posture.

**Fix:** route the confirmed paths through `executeDestructiveRevert({ tool: 'revert', files, backend, workspaceRoot, workspaceName, changeTypeByPath, audit })`. Mirror the toast structure from `cleanStale.ts` — show backup path + Unity-reimport warning when present. Refresh the provider after.

**Tests:** unit test that asserts `bpscm.revertChange` calls `executeDestructiveRevert` with the right shape. Integration test optional — `cleanStale` already covers the underlying revert path against real cm.

---

### B3 — `createLabel` defaults to changeset `0` on empty input

**Where:** `src/commands/label.ts:21`

**Today:**
```ts
const csInput = await vscode.window.showInputBox({
    prompt: 'Changeset ID to label (leave empty for latest)',
    placeHolder: '123',
});
const changesetId = csInput ? parseInt(csInput, 10) : 0;
```

The prompt says "leave empty for latest" but the code coerces empty input to changeset `0` — the initial empty changeset, NOT HEAD. Either silently labels the wrong changeset or errors with a confusing "cs:0 does not exist".

**Fix:** add `backend.getCurrentChangesetId(): Promise<number | undefined>`. CLI impl reads `cm wi --machinereadable` (already used by `getCurrentBranch`) and parses the `CS <id>` prefix. Update `label.ts` to resolve HEAD when input is empty; if resolution fails, show an explicit error instead of falling back to 0.

**Tests:** unit test for the new backend method (mock execCm with `CS 42 ...` stdout, assert returns 42). Skip integration — covered by other workspace-state tests.

---

## 🔴 Broken (W2)

### B2 — `BranchesTreeProvider` is dead code

**Where:** `src/views/branchesTreeProvider.ts` (75 lines, fully implemented, never instantiated)

**Today:** the README claims "Branch explorer — View all branches in the SCM sidebar". At runtime no such view exists — `extension.ts` only registers `bpscm.codeReviewsView` + `bpscm.reviewCommentsView`, and `package.json` lists only those two in `views.scm`. Users access branches only through the QuickPick when running `Switch Branch...`.

**Fix:** register `bpscm.branchesView` in `package.json` under `views.scm`. Instantiate `BranchesTreeProvider` in `extension.ts` and wire it up. Add `view/title` menu entries: refresh, create branch. Add `view/item/context` menu entries on branches: switch to this branch (default click), delete, copy spec. Apply P2's fix as part of the same wave (click → switch directly, no QuickPick re-open).

---

### P2 — Branch tree click opens generic QuickPick instead of switching

**Where:** `src/views/branchesTreeProvider.ts:35-40`

**Today:** when wired up, clicking a branch row sets `item.command = { command: COMMANDS.switchBranch }` with NO arguments. `switchBranch` then opens a QuickPick of all branches.

**Fix:** pass the branch name as an argument; `bpscm.switchBranch` short-circuits the QuickPick when invoked with a target. Backwards-compatible with command-palette usage (no args → still opens QuickPick).

---

## 🟠 Paper-cuts (W3)

### P1 — Merge conflict surface (F6+F9+F17) is MCP-only

**Backend has:** `getMergeContributors`, `abortMerge`, `clearPendingMerge`, `getPendingMergeStatus`, `getWorkcopyDiff(path, 'mergeSrc' | 'mergeDst')`. None of these surface in the VS Code merge command.

**Today:** `bpscm.mergeTo` finishes, shows a toast counting conflicts / auto-resolved, refreshes the SCM panel, and exits. The merge record is written to `.plastic/bpscm/last-merge.json` but the user has no reason to know it exists or what's in it.

**Fix:** new conditional view `bpscm.pendingMergeView` that shows only when `backend.getPendingMergeStatus()` returns a record. Lists conflicts (badge: 🟠 unresolved, ✓ auto-resolved). Inline icons: "Show contributors" (calls `getMergeContributors`, renders revspec card), "Diff vs src" / "Diff vs dst" (uses `bpscm.showDiffAgainst` from P7), "Abort merge" (title bar).

Also: when the merge command finishes and any record was written, end with `"View Pending Merge"` button on the success/warning toast that focuses the view.

---

### P7 — `bpscm_workcopy_diff` has no VS Code surface

**Today:** powerful `against: 'base' | 'mergeSrc' | 'mergeDst'` tool exposed to agents only. The SCM panel's "Open Changes" button does workcopy-vs-base via `vscode.diff` (native).

**Fix:** new command `bpscm.showDiffAgainst` (right-click on any tracked file, plus context menu on SCM rows). Behavior:
1. If file has a pending-merge record entry → QuickPick: `Base` (default) / `Merge source` / `Merge destination`.
2. If not → silently use `Base` (current behavior).
3. Render via `vscode.diff` using `PlasticContentProvider` for the comparison side, never via plaintext-dump of the unified diff (which would be ugly).

Add a `compareTo: 'mergeSrc'` argument shape so the command can be invoked programmatically from P1's pending-merge view.

---

## 🟠 Paper-cuts (W4)

### P5 — `Release Locks` asks user to type item IDs by hand

**Where:** `src/commands/lock.ts:91-101`

**Today:** prompt `'Item IDs to unlock (comma-separated)'` with placeholder `'123, 456'`. User has no way to discover those IDs.

**Fix:** call `backend.listLocks()` (already exists, returns `LockInfo[]` with name + owner + date + id). Present a multi-select QuickPick. Apply the user's choice via `releaseLocks(ids, mode)`.

---

### P3 — `Show File History` is a dead-end QuickPick

**Where:** `src/commands/history.ts:38-42`

**Today:** user picks a changeset and gets an info toast `"cs:42 by alice on 2026-05-01"`. No diff, no open-revision, no follow-up.

**Fix:** after the picked changeset, show a follow-up QuickPick — "Diff against parent / Open this revision / Open in History Graph / Copy changeset ID". Each maps to existing capability:
- Diff against parent → `vscode.diff` between the picked revision and parent via `PlasticContentProvider`.
- Open this revision → `getFileContent(serverpath:...#cs:N)` → virtual document.
- Open in History Graph → focus `bpscm.historyGraphView` filtered to this file (the graph already supports file-scoped filtering).
- Copy changeset ID → `vscode.env.clipboard.writeText`.

---

### P6 — `Update Workspace` dumps conflicts as plaintext

**Where:** `src/commands/update.ts:23-32`

**Today:** when update returns conflicts, the user clicks "Show Conflicts" → virtual plaintext document with newline-joined paths. No clickable links, no per-file diff.

**Fix:** when conflicts surface, refresh SCM panel (CO/CP entries already render there) and replace the "Show Conflicts" action with `"View in SCM Panel"` which focuses the SCM view. If P1's pending-merge view is shipped and applicable, also offer `"View Pending Merge"`.

---

## 🟠 Paper-cuts (W5)

### P9 — Status bar `Changes` item runs refresh on click

**Where:** `src/statusBar/plasticStatusBar.ts:21`

**Fix:** point `changesItem.command` at `workbench.view.scm` (focus the SCM view). Refresh is rarely what you want when clicking the count.

### P10 — Destructive confirmation dialogs aren't proportional

**Where:** `src/commands/branch.ts` (deleteBranch), `src/commands/lock.ts` (deleteLockRules)

**Fix:** standardise the destructive modal template — explicit count + scope ("everyone in this org") + "this cannot be undone" + backup-recoverable callout where relevant. `cleanStale` already does this; the others should match.

### P11 — Error toasts swallow useful hints

**Today:** most catch blocks show `Failed to X: <err.message>`. Output channel has more but the user has to know to View → Output.

**Fix:** add `"View Output"` button to every `showErrorMessage` call in `src/commands/*.ts`. The pattern is already in `plasticScmProvider.ts:269-274`; factor into a small util `showErrorWithOutputAction(msg)`.

### P12 — Branch listings inconsistent: owner vs owner+date

**Today:** SwitchBranch picker shows owner; the (dead) branches tree shows `${owner} · ${date}`. Branch freshness is the most useful disambiguator.

**Fix:** new helper `src/util/dateFormat.ts` returns relative-date strings. Use it in every branch listing: `description: ${relativeDate} · ${owner}`.

### Y2 — Code Reviews tree has no refresh action

**Where:** `package.json` `view/title` for `bpscm.codeReviewsView`

**Fix:** add `bpscm.refreshCodeReviews` command (just calls `codeReviewsTree.refresh()`); wire as `view/title` action.

### Y6 — No surface for `bpscm_changesets_on_branch`

**Fix:** new command `bpscm.showRecentChangesetsOnBranch`. Prompts for branch (QuickPick from `listBranches`) + since (numeric input or "last week"). Renders results as a QuickPick or pipes into the history graph webview.

---

## 🟡 Polish (W6)

### Y1 — No multi-select hint in command titles or docs
Add "Selected" to titles where applicable: `Stage Selected`, `Unstage Selected`, `Revert Selected`. Bumps discoverability that multi-select is supported.

### Y3 — `bpscm.update` progress detail
`cm update --machinereadable` emits per-file progress. Parse it and feed `progress.report({ message })` so the user sees "Updating 47/300" instead of just a spinner.

### Y4 — `bpscm.refresh` button has no debounce visual
Add brief disabled state on the refresh icon while a poll is in flight. The `_polling` lock already serialises; just communicate it.

### Y5 — `bpscm.createLabel` doesn't suggest the current changeset
Use `backend.getCurrentChangesetId()` (B3's new method) as the input's `value`, not just placeholder. Bonus benefit of B3.

---

## Risk register

| Risk | Mitigation |
|---|---|
| B2 lands a new view → users with `views.scm` already populated see UI churn | Single new view, named clearly, fits between Code Reviews and Graph. Test in Extension Development Host before publish. |
| P1's new view fires too often / always shows | Conditional via `when: bpscm.pendingMergeRecord != null` context key set by the provider after `getPendingMergeStatus()`. |
| P7's diff-against-merge-revspec relies on `PlasticContentProvider` resolving non-base revspecs cleanly | Provider already handles `serverpath:<path>#cs:N`; verify it handles bare `cs:N` form too. Add a test if needed. |
| createLabel's HEAD resolution races a concurrent branch switch | The user already picked HEAD-as-default by leaving the field empty — the resolved value being a now-stale cs:N is acceptable. The label still lands on that specific cs. |

---

## What's deliberately out of scope

- **History graph webview** internals (current implementation is solid; tweaks belong in a separate doc).
- **REST backend** parity for the new methods. The CLI backend is the primary path for almost every UI command; REST is only used for code reviews + locks.
- **Theming / icons** — using VS Code's built-in `$(...)` codicons everywhere; no custom icon work planned.
- **Keyboard shortcut bindings** — left to the user via `keybindings.json` for now. We don't reserve any chord defaults.

---

## Approval gate

Each wave is committed independently. After W1 lands and verifies green on Windows, we move to W2. User can pause/repriorise between waves at any time.
