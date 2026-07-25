# Changelog

## [0.7.4] - 2026-07-25

Fixes non-English text showing as `?` throughout the extension — the
history graph panel most visibly. Follow-up to GitHub issue #1, which
0.5.1 fixed only for the diff view.

**Headline:**
- **The corruption was never diff-specific.** `cm.exe` re-encodes *all*
  of its stdout through the active Windows console code page (commonly
  850 or 1252). Any character that code page can't represent is replaced
  with `?` **inside cm.exe**, before a single byte reaches the extension.
  0.5.1 sidestepped this for `cm cat` by writing revision content to a
  temp file (`cm cat --file=`), which bypasses stdout entirely — but
  every *other* command still parsed text off stdout. @zzxiang reported
  the leftover on 2026-07-23: Japanese renders correctly in diffs now,
  but the GRAPH panel is still full of question marks.
- **Fixed generically, at the spawn — not per-parser.** Around twenty
  `--format=` call sites parse free-form user text (`{comment}`,
  `{owner}`, `{path}`, `{title}`, blame `{content}`), so the fix lands at
  the two chokepoints every cm invocation already funnels through:
  `execCmRaw` and `execCmStreamingRaw` in `src/core/cmCli.ts`.
- **New `src/core/cmEncoding.ts`** with the two halves the fix needs:
  - `buildCmSpawn` runs cm on Windows via a generated launcher batch
    (`chcp 65001` then `%*`). The code page has to be set in the *same*
    command session as cm — setting it from a separate process has no
    effect on later siblings. Measured on a stock Windows box, a .NET
    console app printing `変更 café` emits `63 63 20 63 61 66 82`
    ("?? caf\x82") without the launcher and correct UTF-8 with it.
    Arguments are forwarded as ordinary argv entries, so format strings
    containing `|` and paths containing spaces need no shell escaping.
  - `decodeCmOutput` captures raw bytes (`encoding: 'buffer'`) and
    decodes deliberately: strict UTF-8, falling back to latin1 only when
    the bytes provably aren't UTF-8. Letting `execFile` pre-decode would
    replace every undecodable byte with U+FFFD and destroy it — the
    fallback keeps the text recoverable instead.
  - `createCmStreamDecoder` holds partial multi-byte sequences across
    chunk boundaries, so `cm update` progress lines can't be corrupted by
    a codepoint that straddles two reads.
- **Not just cosmetic.** `deleteLabel` reads a label name off stdout and
  feeds it straight back into `cm label delete`, and `parseLockListBare`'s
  owner regex silently *drops* non-ASCII owners entirely.
- **`killActiveChildren` hardened** — on Windows the tracked child is now
  the launcher, and Windows doesn't cascade kills to grandchildren, so
  branch-switch cancellation uses `taskkill /T` to take down the whole
  tree. Without this a cancelled switch would orphan a `cm.exe` still
  holding workspace locks.
- **`cm cat --raw` deliberately excluded** — that path pipes raw *file*
  bytes (including binary assets) straight to disk without decoding, so
  it never touches the console encoder and must not be code-page-wrapped.

Affected surfaces: history graph, branches tree, file history, blame,
labels, locks, code reviews, merge paths, and status paths.

Unit 866 → 893 (+27): byte-accurate decode, the non-UTF-8 latin1
fallback, BOM stripping, split-codepoint stream reassembly, launcher
construction and its write-failure fallback, plus end-to-end coverage of
the real spawn layer (previously untested — the other suites mock
`cmCli` wholesale). The decode and streaming guards were each verified to
fail when the corresponding fix is reverted.

## [0.7.3] - 2026-06-10

Fixes the `ModelService: Cannot add model because it already exists!`
errors that fired when opening diffs — most visibly when clicking a
changed file in the Source Control panel.

**Headline:**
- **Diff model-collision fixed** — the SCM-panel diff opened
  `vscode.diff(bpscm://…?revSpec, file://…)`, but the `QuickDiffProvider`
  returns that *same* bare `bpscm://…?revSpec` URI for the editor gutter.
  VS Code resolved one content-provider URI through two model owners
  concurrently and its non-atomic model-create raced — the loser threw.
  Slow/large files (big `.unity`/`.prefab`) widened the window, so it
  presented as "errors on certain files."
- **Fix is centralized in `openDiffEditor`** — every plastic (`bpscm:`)
  diff side now carries a stable `#bpscm-diff` fragment, giving it a
  text-model identity distinct from the bare gutter/standalone URI. The
  content provider ignores the fragment (it parses only
  authority/query/path), so the revSpec cache key and the 0.7.1 prewarm
  stay aligned. An in-flight guard collapses concurrent identical opens,
  and history-graph file clicks are debounced.
- **Prewarm exonerated** — the 0.7.1 background warmers only fill
  in-memory byte/metadata caches; none create a VS Code model.

Bug-fix only; no new features. +4 unit tests covering the fragment
marking, the in-flight dedupe guard, and the degenerate identical-sides
fallback.

## [0.7.2] - 2026-05-24

Re-ship of the 0.7.1 cm-diff fix that was missing from the 0.7.1 .vsix
because `vsce package` didn't rebuild the bundle. Plus a pipeline guard
so this can't happen again.

**Headline:**
- **`cm diff --machinereadable` fix is now actually shipped** — the
  fix landed in source as part of the 0.7.1 work but `dist/` was stale
  when the .vsix was packaged. End result: 0.7.1 on the marketplace had
  the prewarm code firing `getChangesetDiff` 10× per render against the
  pre-fix bundle, so every call failed through to the slow
  `cm find revision` fallback (~15–20s of cm CPU per history-graph
  render). 0.7.2 contains the same fix as the 0.7.1 source — switched
  to `cm diff --format={path}|{status}`, parser handles the pipe shape.
- **`vscode:prepublish` script added to `package.json`** — `vsce
  package` and `vsce publish` now run `npm run build` automatically, so
  a stale `dist/` can never silently ship again.

No new features, no other code changes. If you installed 0.7.1, this is
a strict bug-fix upgrade; the history-graph prewarm finally works as
designed.

## [0.7.1] - 2026-05-24

Background cache prewarm — clicking a changed file or a recent changeset
now opens its diff editor without paying the ~100-300ms `cm` round-trip
on every click. Plus a `cm diff --machinereadable` regression that
T3's prewarm volume exposed.

**Headline:**
- **Diff prewarm (T1+T2)** — `DiffPrewarmer` enqueues a base-revision
  fetch for every diffable change after each status poll. The
  `PlasticContentProvider` LRU is warm by the time the user clicks.
- **History-graph prewarm (T3)** — `ChangesetPrewarmer` fetches the diff
  for the top-10 visible rows after every graph render. Reconciles on
  filter/search/scroll so off-screen rows release their queue slot.
- **`bpscm.cache.prewarm.*` settings (T5)** — four new keys (`enabled`,
  `concurrency` 1–6, `maxFileBytes`, `historyWindow` 1–100) with live
  updates for everything except concurrency.
- **`cm diff --machinereadable` fix** — every `getChangesetDiff` call was
  failing through to the slow `cm find revision` fallback because cm
  rejects that flag on the diff verb. Switched to the documented
  `--format={path}|{status}` form. T3's 10-cs prewarm wave drops from
  ~15–20s to ~1–2s of cm CPU per render.

### T1 — Concurrency-limited `PrewarmQueue` (`src/util/prewarmQueue.ts`)

Generic dedupe queue with bounded concurrency (default 2 workers),
LRU drop when over `maxQueueSize` (default 200), `boost(key)` to put a
queued entry at the head, `waitForIdle()` for graceful shutdown, and
`cancel(key)` for queued-only cancellation. In-flight tasks are
deliberately not interruptible — cancelling `cm` mid-spawn risks
workspace lock leaks.

### T2 — Working-copy diff prewarm

`DiffPrewarmer` filters incoming `NormalizedChange[]` by
`DIFF_CHANGE_TYPES`, reconciles the queue against the live change set
(cancels queue entries for paths that left), and enqueues a warm task
per remaining diffable change. The task chain `stat()`s the workcopy
(size guard, `shouldPrewarm`) then calls
`PlasticContentProvider.prewarm(uri)` to populate the existing
base-revision LRU. Wired into `_doPollStatus`; cleared on branch switch.

### T3 — History-graph prewarm

`ChangesetPrewarmer` keyed on changeset ID, same in-flight dedupe /
reconcile pattern as T2. Warm callback checks `diffCache.has(csId)`
first so scroll-back into already-cached territory is free. Window size
is live from `bpscm.cache.prewarm.historyWindow`.

### T4 — Shelf-ready `WorkcopyDiffCache` (`src/scm/workcopyDiffCache.ts`)

Stat-validated LRU for `WorkcopyDiff` results. `get()` re-`stat()`s and
auto-invalidates on mtime or size mismatch — the cache is self-correcting
even if the upstream invalidator misses an event. Not yet consumed by
production; built for an eventual MCP-side speedup when profiling shows
the repeat-call pattern.

### T5 — Settings (`bpscm.cache.prewarm.*`)

- `enabled` (bool, default true) — kill switch, live update.
- `concurrency` (1–6, default 2) — worker pool size; takes effect on
  reload (the queue's pool is fixed at construction).
- `maxFileBytes` (≥0, default 1 MiB) — size guard; live update. 0
  disables the guard entirely.
- `historyWindow` (1–100, default 10) — top-N visible changesets to
  prewarm; live update.

All values are clamped in `getConfig()` so out-of-range / `NaN` values
from the settings store can't crash the queue.

### T6 — Integration coverage

`test/integration/diffPrewarmer.test.ts` drives the full warm path
against real `cm.exe`: real `cm find revision` + `cm cat` round-trip,
real `fs.stat` for the size guard, real cache-hit dedupe across two
status waves. 4 cases.

### `cm diff --machinereadable` fix (`src/core/backendCli.ts`)

`cm.exe` rejects `--machinereadable` on the `diff` verb — every
`getChangesetDiff` call has been failing with
`diff: Unexpected option --machinereadable` and falling through to the
slow `cm find revision` chain. Pre-0.7.1 this only fired on user clicks
(rare); 0.7.1's T3 prewarmer fires it 10× per history-graph render,
making the bug catastrophic. Switched the primary diff call and the
`--repositorypaths` fallback to `--format={path}|{status}`, and added
Format 0 to `parseDiffOutput` to handle the pipe-separated
`[quoted-]path|<ACDM>` shape.

Reproduced live against `cm 11.0.16.9961` before fixing. Regression-
guard test asserts the emitted argv contains `--format=` and does NOT
contain `--machinereadable`.

### Stats

- 72 new unit + integration tests (`PrewarmQueue`, `WorkcopyDiffCache`,
  `DiffPrewarmer`, `ChangesetPrewarmer`, `shouldPrewarm`, `getConfig`
  clamping, plus the diff-format parser).
- Design and decisions: `docs/plans/2026-05-24-0.7.1-cache-prewarm-design.md`.
- Verified live on the `testEnviroment` workspace and on a real
  Plastic Cloud workspace via the VS Code activation log.

## [0.7.0] - 2026-05-22

Merge-correctness deep dive. D-series follow-up to the
`friction-plastic-scm-mcp.md` pass-3 and pass-4 reports — closes F17, F18,
F19, F20, F21, F22, F23, F24. Plus two opportunistic 0.6 parser fixes
(branch names with spaces in checkin output + plastic.selector log spam).

**Headline:**
- **F23 auto-advance** — `bpscm_merge` no longer leaves the workspace in
  the MERGE_NEEDED hybrid state. Eliminates the only failure case from
  pass 4 that required GUI recovery.
- **F18 clear-uncommitted-merge** — new `bpscm_clear_uncommitted_merge`
  tool + VS Code title-bar action; finally fills the gap
  `bpscm_abort_merge` left for uncommitted in-flight merges.
- **F17 per-hunk surface** — `bpscm_get_merge_hunks(path)` lists the
  line-level `src/dst/merged` decisions captured via `cm merge
  --printcontributors`, persisted into `last-merge.json`.
- **F24 wholesale-take warning** — `keepSource`/`keepDestination`
  autoResolved entries now carry `discardedSideHasDelta` + a top-level
  `discardedSideWarning` pointing at `bpscm_workcopy_diff against=mergeDst`.

### D1 — `bpscm_merge` auto-advances workspace base (F23, BLOCKER)

`cm merge` creates the merge changeset on the server but does NOT
advance the workspace's configured changeset on its own — files on disk
match the new merge state, but `cm wi` still reports the old base, and
the next checkin errors with MERGE_NEEDED. Pass-4 documented the only
working recovery was the Plastic GUI's "Update Workspace" button;
headless `cm.exe update . --last` returned exit 0 without advancing.

Fix (`src/core/backendCli.ts`):
- After every committed merge into the current branch, the wrapper
  follows up with `cm update . --machinereadable`, then the explicit
  `-c=<changesetId>` form if the base still hasn't moved.
- `MergeResult.workspaceState` reports the outcome:
  `'advanced'` | `'hybrid-needs-update'` | `'not-applicable'` | `'unknown'`.
- `workspaceStateWarning` carries the GUI / `cm update . --changeset=<csId>`
  recovery hint when the advance fails.
- VS Code `bpscm.mergeTo` surfaces the hybrid case as a warning toast
  with a "Show Recovery" action that opens a virtual document with the
  full recovery steps.

### D2 — `bpscm_clear_uncommitted_merge` tool (F18 + F19, HIGH + MED)

Pass-4 had no MCP path to clear an uncommitted in-flight merge:
- `bpscm_abort_merge` targets COMMITTED merges (subtractive-merge revert)
  and throws "No pending merge to abort" without a record.
- `bpscm_undo_checkout` refuses AD (merge-added) files per safety guard.

New tool + backend method:
- Detects merge state via the union of `.plastic/bpscm/last-merge.json`
  AND `cm status` `fromMerge=true` markers.
- Runs `cm unco . -a --dependencies` (F19: `--dependencies` is mandatory;
  bare `cm unco -a` partial-fails on moved-file pairs).
- Two-phase invocation (preview / `confirm_bulk`) matches `cleanStale`.
- Idempotent no-op when there's nothing to clear.
- VS Code title-bar action under the Pending Merge view between
  Clear Record and Refresh.

### D3 — small-fix cluster (F20 + F21 + F22 + F24)

- **F20 — status parser leak**: `cm status` emits `LM <percent>% <src>
  <dst>` similarity-marker lines alongside the legitimate move/replace
  entry. Pre-fix the parser captured `LM 100% c:\old c:\new` into the
  path field with bogus `type: 'replaced'`. Both bare LM lines AND
  RP-prefixed compound LM markers are now skipped.
- **F21 — `bpscm_status` LOD parity with F16**: new
  `levelOfDetail: 'summary' | 'full'` parameter. Defaults to `'summary'`
  when `includeRecentMerge=true` (caps at 200 entries + emits
  `totalCount` / `changesCountByType` / `_summary`). Plain status
  unaffected.
- **F22 — `workcopy_diff against=mergeDst` path normalization**:
  `MergeConflictInfo` stores bare `cs:N` revspecs. Passing those
  straight to `cm cat cs:N` cats the WHOLE CHANGESET, not the file —
  call failed with "Could not fetch cs:1256". Wrapped to
  `serverpath:/<conflict.path>#cs:N` before the fetch so
  `catAtChangeset`'s resolveRevisionId path can translate to `revid:N`.
- **F24 — wholesale-take warning**: per-entry
  `discardedSideHasDelta` on `keepSource`/`keepDestination`
  autoResolved entries. Top-level `discardedSideWarning` lists the count
  + the `bpscm_workcopy_diff against=mergeDst/mergeSrc` command to
  inspect each dropped side. VS Code merge command surfaces as a warning
  toast with a "View Pending Merge" button.

### D4 — per-hunk resolution surface (F17, HIGH)

Pass-4 documented that even with F2 (auto-resolved surface) and F17's
first wave (`against=mergeSrc/mergeDst` on workcopy_diff), per-line
decisions stayed invisible. UCC.cs showed a 2-byte em-dash delta against
base but multi-hunk against dev — and the wrapper had no way to say
"lines 100–115 took src, 200–205 took dst".

- `executeMerge` adds `--printcontributors` to its cm invocation (non-
  destructive flag; older cm versions degrade gracefully to "no per-hunk
  data").
- Merge parser gains a `'contributor'` event kind; defensive
  `parseContributorLine` accepts CONTRIB / HUNK / MERGE_HUNK /
  FILE_HUNK / CONTRIBUTOR; source tokens map tolerantly (`src/source`
  → 'src', `dst/dest` → 'dst', `merge/3way` → 'merged',
  `base/ancestor` → 'base'); unknown tokens preserve `rawSource`.
- `PendingMergeRecord.mergeHunksByPath` persists the buckets into
  `.plastic/bpscm/last-merge.json`.
- New `backend.getMergeHunks(path)` + `bpscm_get_merge_hunks` MCP tool
  with case-insensitive suffix matching identical to
  `getMergeContributors`.

### Opportunistic 0.6.0 follow-ups

- **Checkin output parser** — `cm checkin --machinereadable` on modern
  cm doesn't always echo a `br:` line, and the old regex stopped at the
  first whitespace so branch names with spaces couldn't parse. New
  greedy regex + `getCurrentBranch()` fallback when no match.
- **plastic.selector log spam** — `detectWorkspace` was logging an
  ERROR-level line on every 3s status poll when the selector parse
  failed. One-shot latch + accepts `rep "…"` keyword variant +
  downgraded to info-level (the `cm wi` fallback already handles the
  resolution).

### Tests

- Net +30 unit tests across `mergeParser.test.ts`, `mergeBackend.test.ts`,
  `cliParsing.test.ts`, `workcopyDiff.test.ts`, plus new
  `clearUncommittedMerge.test.ts` and `getMergeHunks.test.ts`.
- 798/798 passing on Windows (was 765 at 0.6.0 cut).

## [0.6.0] - 2026-05-22

VS Code UX audit completion (`docs/plans/2026-05-22-vscode-ux-audit.md`). Six
waves of fixes (W1–W6) closing every B/P/Y item from the audit, plus two
correctness fixes for the diff surface itself. Brings the IDE into parity with
the MCP tools shipped in 0.5.0–0.5.2 — every MCP capability around in-flight
merges, conflict resolution, and workcopy diff now has a click path in the SCM
sidebar — and lifts day-to-day polish across the board (multi-select hints,
progress reporting, relative-date branch labels, etc.).

**Headline:**
- **Pending Merge view** for in-flight conflicts (W3)
- **Branches tree** wired up + click-to-switch (W2)
- **Real `Revert Change`** instead of a no-op stub (W1)
- **Per-file progress** during `Update Workspace` (W6)
- **Diff editor fix** so SCM/graph diffs actually show changes (post-W6)

### Added

- **Pending Merge view** (P1, HIGH) — new conditional tree under the SCM
  sidebar (`bpscm.pendingMergeView`). Visible only while
  `.plastic/bpscm/last-merge.json` exists OR `cm status` reports
  `fromMerge: true` paths the wrapper has no record for. Rows show one entry
  per touched file (⚠ unresolved, ✓ auto-resolved, ? untracked) with the
  source/destination revspecs and resolution direction inline. Title-bar
  actions: Abort Merge, Clear Record, Refresh. Context-menu / inline actions:
  Show Contributors, Diff vs Source, Diff vs Destination.
- **`bpscm.showDiffAgainst` command** (P7, HIGH) — VS Code surface for the
  `bpscm_workcopy_diff against=...` API shipped in 0.5.2. Right-click a
  tracked file ("Compare With…") and pick Base / Merge source / Merge
  destination; pinned variants (`bpscm.diffAgainstMergeSrc` /
  `bpscm.diffAgainstMergeDst`) drive the inline-icon actions on Pending Merge
  rows. Without these, mergeSrc/mergeDst were MCP-only.
- **`bpscm.pendingMergeActive` context key** — set after every status poll so
  the new view appears / disappears in step with workspace state. Drives the
  conditional "Compare With…" entry on the SCM resource menu, too.
- **"View Pending Merge" action on the merge result toast** — clicking it
  focuses the new view so the user lands on the conflict list without
  hunting through the sidebar.

### W1 — load-bearing bug fixes

- **B1 (HIGH) — `bpscm.revertChange` was a no-op stub.** Now routes through
  `executeDestructiveRevert` with `tool: 'revert'`, mirroring `cleanStale`'s
  destructive-action template (preview, bulk warning, Unity-critical warning,
  backup-on-write). Revert now actually reverts.
- **B3 (HIGH) — `bpscm.createLabel` defaulted to changeset 0** when the user
  left the input empty. Now resolves HEAD via `cm wi` and surfaces it as the
  default value (not a placeholder), refusing to fall back to 0 when HEAD
  can't be resolved.

### W2 — Branches tree

- **B2 (MED) — Branches tree existed but was never registered.** The
  `BranchesTreeProvider` has been in the repo since 0.3; the README advertised
  "Branch explorer" but users only ever got a QuickPick. Registered as
  `bpscm.branchesView` in the SCM sidebar with `bpscm.refreshBranches` /
  `bpscm.copyBranchSpec` commands, title-bar New / Refresh actions, and
  context-menu Switch / Delete / Copy Spec.
- **P2 (MED) — Clicking a branch row re-opened the QuickPick.** Tree-row
  click now passes the branch name to `bpscm.switchBranch`; the command
  short-circuits the picker when it has a name. Delete-from-tree-context
  works without the picker, too.

### Migrated (MCP backend → VS Code surface)

- `bpscm_list_pending_merges` → Pending Merge tree
- `bpscm_get_merge_contributors` → "Show Contributors" row action
- `bpscm_abort_merge` → Abort Merge title-bar action (with modal confirm +
  backup-aware toast)
- `bpscm_clear_pending_merge` → Clear Record title-bar action
- `bpscm_workcopy_diff against=...` → Compare With… / inline diff buttons

### W4 — common-flow polish

- **P5 (paper-cut) — `Release Locks` asked users to type item IDs by hand.**
  New `backend.listLocks()` parses `cm lock list` (formatted + bare fallback);
  the VS Code command now shows a multi-select QuickPick populated with active
  locks (path, owner, branch, date). Falls back to the prior freeform prompt
  on cm versions / setups where listing isn't supported, so the command never
  regresses. REST throws NotSupportedError — the OpenAPI spec exposes only
  DELETE on /locks. Hybrid backend routes `listLocks` to the CLI side.
- **P3 (paper-cut) — `Show File History` was a dead-end QuickPick.** Picking
  a revision now opens a follow-up picker with four real actions:
    - Diff against parent — `vscode.diff` between the picked `revid:N` and
      the next-older entry's revspec (when one exists).
    - Open this revision — virtual document via PlasticContentProvider.
    - Open in History Graph — focus the graph; follow-active-editor filters
      it to the file.
    - Copy changeset ID — `cs:N` to the clipboard.
- **P6 (paper-cut) — `Update Workspace` dumped conflicts as plaintext.** Now
  refreshes the SCM panel first, then shows "View in SCM Panel" (focuses the
  panel where CO/CP entries already render). When a pending-merge record
  exists (W3 view), also offers "View Pending Merge".

### W5 — same-day polish wins

- **P9 (paper-cut) — Status bar `Changes` badge ran a manual refresh on
  click.** The poller already keeps that count fresh and the user almost
  always wants the SCM panel itself — repointed at `workbench.view.scm`.
- **P10 (paper-cut) — Destructive confirmation dialogs weren't proportional.**
  `deleteBranch` and `deleteLockRules` now match `cleanStale`'s modal
  template: explicit count + scope ("this organization", "this repository"),
  cannot-be-undone callout, distinct button labels ("Delete Branch", "Delete
  All Rules") instead of the generic "Delete".
- **P11 (paper-cut) — Error toasts swallowed useful hints.** New
  `src/util/errorToast.ts` exposes `showErrorWithOutputAction(message, err)`
  which shows the toast with a "View Output" button that focuses the Plastic
  SCM channel. Applied to every catch-block error toast in
  `src/commands/*.ts` (16 sites across 14 files).
- **P12 (paper-cut) — Branch listings were inconsistent.** The SwitchBranch
  picker showed only owner; the tree showed absolute date + owner. New
  `src/util/dateFormat.ts` produces relative strings ("2 days ago", "3
  weeks ago"); both surfaces now show
  `${relativeDate} · ${owner}` with the absolute date in the tooltip /
  detail. Branch freshness is the most useful disambiguator.
- **Y2 (polish) — Code Reviews tree had no refresh action.** New
  `bpscm.refreshCodeReviews` command + view title-bar entry.
- **Y6 (polish) — `bpscm_changesets_on_branch` had no IDE surface.** New
  `bpscm.showRecentChangesetsOnBranch` command — prompts for branch (with
  current marked), then "since cs:N" or default last-100, renders results
  as a QuickPick sorted newest-first, and hands off to the history graph
  on selection.

### W6 — pure-polish wins

- **Y1 (polish) — Multi-select titles surface support.** `Stage`, `Unstage`,
  `Revert Change` → `Stage Selected`, `Unstage Selected`, `Revert Selected`
  in the command palette + menus. Discoverability for multi-select that
  already worked but didn't advertise itself.
- **Y3 (polish) — `Update Workspace` shows per-file progress.** New
  streaming exec path (`execCmStreaming` in `src/core/cmCli.ts`) emits one
  callback per stdout line; `backend.updateWorkspace(onProgress)` exposes
  it through the interface; the UI feeds each touched path into the
  `withProgress.report({ message })` reporter as `${count} · …/${file}`.
  No more bare spinner during multi-minute updates.
- **Y4 (polish) — `Refresh` button shows a busy spinner during the poll.**
  `bpscm.refresh` now wraps `provider.refresh()` in `withProgress` with
  `ProgressLocation.SourceControl`, so the user sees the click landed
  instead of guessing. The provider's `_polling` lock already serialises
  the actual work — this just communicates it.
- **Y5 (polish) — `Create Label` pre-fills HEAD as the input value.** This
  shipped as a side-effect of B3 in W1: `value: head ? String(head) : ''`
  resolves HEAD via `cm wi` and pre-fills the input so the user can hit
  Enter without retyping. Marked complete for audit closure.

### Fixed (post-audit)

- **Diff editor showed the whole file with no change-focus or wrong
  highlights.** Two distinct bugs, same symptom area:
  - `diffEditor.hideUnchangedRegions.enabled` was only applied by the
    history graph; the SCM panel `Open Changes`, the new `Compare With…`,
    and the file-history "Diff against parent" follow-up called
    `vscode.diff` directly. Centralised into `src/util/diffView.ts`
    (`openDiffEditor`) so every BetterPSCM diff entry point applies the
    setting consistently.
  - `cm cat <path>` with no revspec returns the working copy on this cm
    version, not the loaded base — so the SCM panel diff showed identical
    sides. The graph changeset diff additionally returned an empty parent
    side when `cm find revision` didn't match the stored `item` path
    format. Fixed by resolving workspace HEAD up front and routing
    through a new `catAtChangeset(serverPath, csId)` helper that tries
    `revid:N`, `serverpath:/path#cs:N`, and a fuzzy `item like '%/basename'`
    fallback before giving up. `getBaseRevisionContent` (backups + workcopy
    diff base side) routes through the same path so backups stop using
    working-copy bytes as the "base".
- **`showErrorWithOutputAction` crashed test mocks** that returned a
  non-Thenable from `showErrorMessage`. The util now guards `.then` chaining
  so real VS Code keeps the View Output follow-up and tests that don't
  pre-configure the mock don't fall over.

### Tests

- New `pendingMergeTreeProvider.test.ts` covers record-present, record-absent
  with untracked files, and the empty-state branches.
- New `pendingMerge.test.ts` covers abort confirm/cancel and contributor
  lookup error paths.
- New `diffAgainst.test.ts` covers QuickPick rendering with merge contributors,
  base-fallback for unmatched paths, and the pinned mergeSrc/mergeDst handlers.
- New `lock.test.ts` covers the multi-select picker, freeform fallback when
  listLocks returns []/throws, and the no-valid-IDs warning path.
- New `history.test.ts` covers the four follow-up actions (Diff vs parent,
  Open this revision, Open in History Graph, Copy changeset ID) plus the
  no-parent edge case.
- New `update.test.ts` covers the conflict-navigation flow and the
  pending-merge augmentation.
- `backendCli.test.ts` gains listLocks parse + failure-fallback tests.
- New `dateFormat.test.ts` covers minute/hour/day/week/month/year boundaries,
  ISO parsing, parse-failure pass-through, future-date fallback, empty input.
- New `errorToast.test.ts` covers the toast payload, logError forwarding,
  the "View Output" focus action, and the no-error-supplied skip path.
- New `updateProgressParser.test.ts` covers the `cm update` line parser —
  bare paths, STATUS / Total / conflict skips, Windows-backslash paths,
  whitespace tolerance, and the no-slash filename edge.
- `backendCli.test.ts` gains a streaming-updateWorkspace test that verifies
  the onProgress callback fires per file and the buffered path is bypassed
  when streaming is requested.

## [0.5.2] - 2026-05-22

Follow-up wave from a second re-test of the 0.5.1 fixes against a real DA
merge. Closes F14–F17 from `friction-plastic-scm-mcp.md` AND promotes three
MCP-only behaviors (F7 Unity-reimport warning, F13 protectedPaths guard, F14
stale-merge detection) into the backend so the VS Code merge command surfaces
them too. Net surface bump: 23 → 24 MCP tools (new `bpscm_clear_pending_merge`).

### Added

- **`backend.getPendingMergeStatus()`** — F14 (0.5.2). Returns
  `{ record?, untrackedMergeFiles? }`. When no `.plastic/bpscm/last-merge.json`
  exists but cm status reports `fromMerge: true` paths, the new
  `untrackedMergeFiles` field lists them so callers learn the workspace has
  unrecorded merge state (pre-0.5.0 merge, manual delete, MCP server reconnect).
- **`backend.clearPendingMerge()`** — F14. Idempotent delete of the persisted
  record. Used by both `bpscm_clear_pending_merge` and any future VS Code
  reset-merge-tracking command.
- **`bpscm_clear_pending_merge` MCP tool** — explicit reset path.
- **`against` param on `bpscm_workcopy_diff`** (F17, HIGH). `'base'` (default,
  pre-0.5.2 behavior) compares workcopy to base. `'mergeSrc'` / `'mergeDst'`
  fetch the corresponding contributor's revspec from the persisted merge
  record and diff against it — answers "what src-side changes did the
  auto-resolution drop?". Response shape gains `against`, `comparisonBytes`,
  optional `comparisonRevSpec` (renames the old `baseBytes` to the more
  general `comparisonBytes`).
- **`levelOfDetail` param on `bpscm_merge` preview** (F16, MED). `'summary'`
  (default) drops `sourceOnlyChanges` / `directoryOps` arrays so a 300-path
  merge preview stays within the tool-output cap; counts are still surfaced
  via `sourceOnlyCount` / `directoryOpsCount`. `'full'` returns the complete
  MergeReport.

### Migrated (MCP-only → backend, surfaces to VS Code too)

- **F7 Unity-reimport warning** — `MergeResult.unityReimportWarning` populated
  by `backend.executeMerge` whenever the merge touched
  Unity-reimport-triggering extensions (.cs / .shader / .compute / .mat /
  .asset + the Unity-critical set) or exceeded the bulk threshold. The VS
  Code merge command now shows a `vscode.window.showWarningMessage` with
  the same wording the MCP tool returned in 0.5.0.
- **F13 protectedPaths guard** — `backend.executeMerge` accepts
  `{ protectedPaths, protectedPathsAction }` in a new `options` arg and
  returns `protectedPathsViolations` / `aborted` / `abortReason` in
  `MergeResult`. MCP tool delegates instead of running the check itself.
  VS Code merge command surfaces violations via a warning toast.
- **F14 stale-merge-record detection** — `getPendingMergeStatus` (above).

### Fixed

- **F15 — `bpscm_changesets_on_branch limit=N` threw "Unexpected option --limit"**
  (LOW). `cm find` doesn't support `--limit`; the wrapper now slices the
  result client-side. Unit-test argv assertion flipped from "must contain
  --limit" to "must NOT contain --limit", plus a new test that verifies the
  client-side slice when the row count exceeds the requested limit.
- **`getBaseRevisionContent` had the same UTF-8 truncation bug as
  `getFileContent`** — both produced garbled bytes for non-ASCII files via
  `Buffer.from(stdout, 'binary')`. Now routes through the same
  `cm cat --file=<temp>` path as `getFileContent`, fixing backup creation
  and the base side of every workcopy diff for Japanese / Chinese / Korean /
  non-ASCII Latin files. Spotted while migrating F17 (which exposed the
  base path to the same scrutiny).

### Tests

- Unit suite gains 6 new tests across F7/F13/F14/F15/F17 (~684 total).
  Updated existing assertions where field shapes changed (`baseBytes` →
  `comparisonBytes`, `--limit` argv expectation).
- Integration suite unchanged (still 48/48).

## [0.5.1] - 2026-05-22

Hotfix for the first user-reported issue on 0.5.0 — thanks @zzxiang
([#1](https://github.com/Lint111/BetterPSCM/issues/1)).

### Fixed

- **Non-English text rendered as garbage in the diff view** (GitHub #1).
  `cm cat --raw` writes the file's bytes to **stdout**, which on Windows
  goes through the active console code page. Any character that doesn't
  fit the code page (Japanese / Chinese / Korean / accented Latin in some
  locales) was substituted with `?` BEFORE the bytes ever reached Node.
  A second bug stacked on top: the wrapper called
  `Buffer.from(stdout, 'binary')`, which reinterpreted the surviving JS
  string as latin1 and truncated any multi-byte codepoint to its low byte.
  Net effect: Japanese text in `.cs` / `.md` / `.txt` files showed up as
  question marks and mojibake in the inline diff.

  Fix: `catRevision` now invokes `cm cat <rev> --file=<tempPath>` so cm
  writes raw bytes directly via its own File I/O — stdout encoding is
  out of the loop entirely. The function tries the OS tmpdir first
  (fast, no workspace pollution) and falls back to a workspace-relative
  path under `.plastic/bpscm/` if cm can't reach the tmpdir (covers the
  WSL→Win cm interop case where Node sees `/tmp/...` but cm.exe doesn't).

### Tests

- Unit 678 → 679 (+1 — UTF-8 round-trip regression guard in `backendCli.test.ts`
  using a Japanese / em-dash / accented / emoji buffer).
- Integration 46 → 48 (+2 — `utf8RoundTrip.test.ts` covers Japanese mixed-script
  text and a 16-byte synthetic-binary fixture round-tripped through real cm.exe).

## [0.5.0] - 2026-05-21

Major headless-safety + merge-subsystem release. Addresses every blocker, major, and quality-of-life item from the 2026-05-21 friction dispatch list (F1–F13). The merge code path is rewritten from substring-grep heuristics to a structured machine-readable parser; a two-layer guard prevents `cm` GUI footguns from ever reaching the shell; and a new conflict-surface adds tools for auditing and reverting in-flight merges. See `docs/plans/2026-05-21-mcp-merge-fixes.md` for the full dispatch list and design.

### Added

- **Two-layer headless safety guard** (`src/core/cmGuard.ts`) — every `cm` invocation routes through a centralised rules table that auto-injects `--machinereadable`/`--fieldseparator`/`--endlineseparator` on merge/status/find, rewrites bare `cm diff <path>` to text-mode, and rejects `cm gui` / `wkgui` / `branchexplorer` / `showmergetool` outright. Throws `CmGuardRejection` on reject; logs every rewrite. Per-call `skipGuard` opt-out.
- **PreToolUse Bash hook** (`scripts/cmGuardHook.js`) — Claude Code hook that loads the same rules table from `dist/cmGuard.js` and intercepts agent shellouts to `cm` / `cm.exe` outside the MCP server. Shell-aware parser handles env prefixes, pipes, `&&`/`||`, quoted strings. Idempotent installer (`scripts/install-hook.js`) with `--project` opt-in scope and `--uninstall` mode.
- **`bpscm_workcopy_diff` MCP tool** — headless working-copy-vs-base unified diff. Fetches the base via `cm cat`, reads the workcopy from disk, runs both through the `diff` npm package's `createTwoFilesPatch`. NUL-byte heuristic flags binaries with `isBinary: true`; identical files short-circuit with `unchanged: true`. The headless-safe replacement for direct `cm diff <path>` calls.
- **`bpscm_list_pending_merges` / `bpscm_get_merge_contributors` / `bpscm_abort_merge`** — full conflict surface (F9). Every `executeMerge` writes a versioned record to `.plastic/bpscm/last-merge.json`; the three new tools read it, locate a specific conflict's contributors (`{ srcRevSpec, dstRevSpec, baseRevSpec, resolution, pending }`), and revert a merge via a non-destructive subtractive-merge changeset.
- **`bpscm_changesets_on_branch` MCP tool** (F12) — range query on `cm find changeset where branch='<b>' and changesetid >= <since> and changesetid <= <until> order by changesetid desc`. Designed for merge-review audits: "what landed between cs:N and HEAD?".
- **`bpscm_branches` filters** (F8) — `currentOnly`, `pattern`, `owner`, `since` params. `owner`/`since` fold into a `cm find branch where ...` clause (single-quote escaped); `pattern` is applied client-side (case-insensitive substring); `currentOnly` short-circuits via `getCurrentBranch`.
- **`bpscm_status` `includeRecentMerge` param** (F6) — when true, augments `cm status` output with files the most recent merge touched but cm omits. Synthetic entries carry `mergeOrigin: 'mergedClean' | 'mergedAutoResolved'` so callers can distinguish them.
- **`bpscm_merge` `mergeStrategy` param** (C2) — `'threeWayAuto' | 'keepSource' | 'keepDestination' | 'manual'`. `threeWayAuto` (default) and `manual` run preview-first and refuse to execute when a conflict would force Plastic to spawn the mergetool. `keepSource`/`keepDestination` map to `--keepsource`/`--keepdestination` and execute unconditionally.
- **`bpscm_merge` `protectedPaths` + `protectedPathsAction` params** (F13) — glob-matched deletion guard. Pre-execute preview pulls every deletion (sourceOnlyChanges + DEL dirOps), matches against caller-supplied globs, and either attaches `protectedPathsViolations` to the response (`warn`, default) or refuses execution and returns `{ aborted: true, abortReason }` with `changesetId: 0` (`abort`).
- **`bpscm_merge` `unityReimportWarning`** (F7) — response field attached when the merge touched Unity-reimport-triggering extensions (`.cs`, `.shader`, `.compute`, `.mat`, `.asset` + the Unity-critical set) OR more than the bulk threshold of files. Same wording as `bpscm_clean_stale`.
- **`NormalizedChange.fromMerge` + `mergeContext`** (F3) — promoted from the previously-mis-parsed status suffix into structured fields. `fromMerge: true` + `mergeContext: 'Merge from 122'` replaces the broken `"path False Merge"` concatenation.
- **`IsFileStaleOptions.awaitCleanup`** — opt-in flag on `isFileStale` to await the temp-file unlink before returning. Production keeps the fire-and-forget default for speed; tests pass `true` for deterministic file-system assertions.
- **`docs/plans/2026-05-21-mcp-merge-fixes.md`** — full design doc covering the F1–F13 dispatch list, checkpoint structure, risk register, and locked decisions.

### Fixed

- **F1 — merge preview returned cm's usage banner as conflicts**. The v0.4 wrapper passed a fictional `--preview` flag, then split cm's "Usage:..." help text into the `conflicts` array. The new preview path runs `cm merge <src> --to=<dst> --machinereadable` (no `--merge`) and parses `FILE_SRC` / `FILE_CONFLICT` / `APPLY` lines. The parser throws `MergeParseError` when it sees a usage banner so the wrapper never substitutes help text for real data.
- **F2 — merge silently dropped auto-resolved conflicts**. The v0.4 wrapper only inspected output for the substring "conflict" when cm exited non-zero. With destination-bias auto-resolution cm exits 0, so source-side changes vanished without warning (this lost real dev code in the source session). The new parser walks every `FILE_CONFLICT` line regardless of exit code and surfaces auto-resolved entries in `MergeResult.autoResolved` separately from unresolved `conflicts`. `mergedPaths` lists every file the engine touched.
- **F3 — `cm status --machinereadable` suffix mis-split into the path field**. Plastic 11.x emits `<path> <True|False> NO_MERGES` or `<path> <True|False> Merge from <N>`; the v0.4 two-trailing-token heuristic only handled the 3-token `NO_MERGES` form. The 5-token `Merge from N` form left ` False Merge` glued onto the path. New canonical-suffix regex peels both shapes cleanly; the two-token heuristic remains as a fallback for cm version drift.
- **F5 — `cm merge` spawned the externally-registered mergetool despite `--nointeractiveresolution`**. That flag only blocks cm's in-process prompts, not the mergetool launch from `client.conf`. `threeWayAuto`/`manual` strategies now run preview-first and refuse to execute when a conflict exists, so `cm merge --merge` is never invoked in a state that could trigger the spawn. Captured visible-to-user during C2 development (the user reported orphan mergetool windows in the taskbar mid-session).
- **F6 — files the merge engine touched were invisible in `cm status`**. Destination-bias auto-resolutions modify the workspace but don't show up in cm's pending-changes list. The `includeRecentMerge` flag folds them in from the persisted record.
- **F10 — `cm history` dropped feature-branch revisions**. Without `--moveddeleted`, history for a file that was renamed at any point silently truncates at the rename. The fix adds the flag so the 2026-05-21 EnemyAIController.cs scenario (cs:1256 missing from history despite touching the file) no longer happens.
- **F11 — `backupNote` text was a dead end**. Tools that returned `bpscm_restore_backup` as the recovery path didn't tell callers how to load it. The text now spells out `ToolSearch select:mcp__plastic-scm__bpscm_restore_backup` so deferred-tool flows are self-documenting.
- **`cm.exe diff <path>` and `cm.exe merge` direct shellout** (F4, partial F5) — the C1 Bash hook now blocks these from agent shellouts. Tool descriptions also call out the risk explicitly.
- **`staleDetection` cleanup test flake under load** — the fire-and-forget unlink in `isFileStale` race-conditioned with a single-`setImmediate` assertion. New `awaitCleanup: true` option lets the test await the syscall deterministically while production keeps the fast path. Verified across 3 consecutive full-suite runs with zero flake.

### Refactored

- **`MergeReport` / `MergeResult` shape** — flat `conflicts: string[]` replaced with structured `MergeConflictInfo[]` carrying `{ path, conflictIndex, srcRevSpec, dstRevSpec, baseRevSpec?, resolution }`. `MergeReport` gains `sourceOnlyChanges` / `directoryOps` / `changesetsToMerge`; `MergeResult` gains `autoResolved` / `mergedPaths`. New `MergeStrategy` enum, `MergeConflictResolution` discriminator, `MergeContributors` and `AbortMergeResult` interfaces.
- **`src/core/mergeParser.ts`** — extracted from the backend so the F1+F2 parsing contract is unit-testable in isolation. Single source of truth for both preview and execute output shapes; handles both workspace-merge (DO_* events) and merge-to (`CHANGESET` line) modes.
- **`src/core/pendingMergeStore.ts`** — versioned JSON record at `.plastic/bpscm/last-merge.json`. Idempotent clear, version-gated read, conflict-resolution-update helper.
- **`src/util/glob.ts` + `src/util/protectedPaths.ts`** — minimal glob matcher (no minimatch dependency) and the F13 violation-detection logic factored out for testability.
- **`bpscm_diff` + `bpscm_merge` tool descriptions** — explicit "do not shell out to `cm.exe`" notes pointing at the C1 guard / new MCP tools.

### Tests

- Unit: 472 → 677 (+205). New files: `cmGuard.test.ts` (32), `cmGuardHook.test.ts` (35), `mergeParser.test.ts` (22), `mergeBackend.test.ts` (16), `pendingMergeStore.test.ts` (11), `conflictResolution.test.ts` (10), `workcopyDiff.test.ts` (7), `c6QolBatch.test.ts` (18), `glob.test.ts` (18), `protectedPaths.test.ts` (9). `cliParsing.test.ts` gains 4 F3 tests; `staleDetection.test.ts` gains a regression-guard for the fire-and-forget default.
- Integration: 18 → 46 (+28). New files: `cmGuard.test.ts` (13 — both Layer A + Layer B), `merge.test.ts` (6 — F1+F2+F5 regression guards including the mergetool-no-spawn check), `conflictResolution.test.ts` (5 — record write, contributors lookup, status augmentation, subtractive abort), `workcopyDiff.test.ts` (3). `fileHistoryAndBlame.test.ts` gains an F10 regression guard. Verified zero orphan `mergetool.exe` processes after every run.
- Verified across 3 consecutive `npm test` runs with no flake. Integration: 46/46 every run.

### Dependencies

- Added `diff` (^9) and `@types/diff` (^7) — used by `bpscm_workcopy_diff` for unified-diff generation. ~30 KB added to the bundle, pure JS, zero transitive deps that matter.

## [0.4.1] - 2026-04-10

### Fixed

- **Stale detection false positives dropping modified CO files** — `COMMITTABLE_CHANGE_TYPES` excluded `checkedOut`, causing the poll loop to silently filter ALL CO files from the SCM panel and prune them from staging. In exclusive-checkout workspaces (common with Unity), modified files keep the CO status, so genuinely modified files were being lost before checkin. CO is now committable; truly stale COs are handled downstream by `_checkinWithRetry` and the explicit `cleanStale` command.
- **History graph `{type}` placeholder** — `cm history --format` does not support `{type}`; removed to prevent parse failures.
- **History graph `--dateformat` flag** — unsupported in `cm history` and `cm annotate`; removed from both commands.
- **History graph dropping commits with multi-line or `#`-containing comments** — changeset parser now correctly handles comments that span multiple lines or include `#` characters.

### Tests

- Unit test count: 465 → 472 (+7). Added changeset parsing tests for multi-line and `#` comments.

## [0.4.0] - 2026-04-07

### Added

- **Clean Stale Changes** SCM command (`bpscm.cleanStale`) — new icon in the SCM title bar that scans the current change list for files reported as `changed`/`checkedOut` whose working copy is byte-identical to the base revision (the Unity reimport "stale CH" pattern). Confirms before reverting, displays the Unity-critical file count, writes a backup, and shows the surviving paths if the revert was incomplete.
- **Integration test tier** under `test/integration/` — opt-in suite that drives a real `cm` binary against a throwaway Plastic workspace. Catches CLI semantics bugs that mocked unit tests cannot see. 14 tests across `undoCheckout`, `destructiveOps` backup creation, `addToSourceControl`, `getStatus` path round-trip, and `checkin` lifecycle. Run via `npm run test:integration`. See `test/integration/README.md` for setup.
- **PlasticContext** — explicit per-workspace context (`{ workspaceRoot, cmPath }`) that replaces module-level cm globals. Both the extension and the standalone MCP server build their own context on startup; integration tests construct isolated `CliBackend` instances per fixture. Enables future multi-workspace support and parallel test execution.
- **Shared destructive-ops layer** (`src/core/destructiveOps.ts`) — `executeDestructiveRevert` orchestrates backup, audit logging, bulk-operation guard, and Unity-critical / reimport classification. Both the UI Clean Stale command and the MCP `bpscm_clean_stale` / `bpscm_undo_checkout` tools route through it, so their safety posture stays in sync.
- **`BetterPanel` base class** for webview panels — extracts the `createWebviewPanel` + `onDidDispose` + `onDidReceiveMessage` + dispose-once boilerplate. `CodeReviewPanel` and `ReviewSnippetPanel` now extend it.
- **WSL ↔ Windows path translation** in `stripWorkspaceRoot` — `cm.exe` always emits Windows-form paths even when run from WSL Node, so the workspace-root comparison now translates `/mnt/c/...` → `c:/...` before stripping the prefix. Fixed a latent bug where `NormalizedChange.path` returned absolute Windows paths from a WSL-driven extension.
- **Webview panel modules** under `src/views/panels/<name>/` — historyGraph and codeReview panels' inline HTML/CSS/JS extracted into sibling `styles.ts` and `client.ts` files. `historyGraphPanel.ts` dropped from 1176 → 899 lines.

### Fixed

- **`cm undocheckout -a` flag** — `CliBackend.undoCheckout` did not pass `-a` to `cm undocheckout`, which made the call a silent no-op on locally-modified (CH) files. Plastic only handles CO state by default; the `-a` flag is required to also revert CH content. This bug was masking failures in `bpscm_clean_stale`, `bpscm_undo_checkout`, and `branchSwitch "Shelve"` / `"Discard"` for any locally-modified file. Diagnosed by adding stdout/stderr surfacing to the wrapper, then verified directly against `cm.exe`.
- **`undoCheckout` empty-paths guard** — passing `[]` would invoke `cm undocheckout -a --silent` with no items. Plastic's behavior for that combination is undocumented; defending now via an early-return matches the existing pattern in `addToSourceControl` and `removeFromSourceControl`.
- **Backup directory traversal hardening** — `sanitizeWorkspaceName` (now `sanitizePathComponent`) only stripped `<>:"/\|?* `, NOT `..`. The `tool` parameter from `executeDestructiveRevert` had no sanitization at all. Both flow into backup directory paths via `path.join`, which resolves `..` as parent traversal. Not currently attacker-reachable (internal callers hardcode tool names) but defense-in-depth: now strips `..` sequences and forces single-component names via `path.basename`.
- **`isFileStale` bare `catch {}`** in `staleDetection.ts` — silently swallowed all errors including programming bugs. Now logs the error before returning the safe default so genuine failures surface in the output channel.
- **`hashFile` stream cleanup** — explicitly calls `stream.destroy()` in the error handler to guarantee file descriptor release on error paths.
- **`createPlasticContext` validation** — throws on empty `workspaceRoot` or `cmPath` instead of constructing a context that crashes later at spawn time.
- **`cleanStale` O(n×m) lookup** — change-type lookup now uses a precomputed `Set` instead of `Array.includes()` inside the loop. Trivial today; cliff for future scale.
- **Integration fixture cleanup** — the `afterEach` hook now reverts AD records on the auto-added parent directory of newly-added scratch files, not just the file records themselves. Without this, `rmSync` would leave `AD+LD` orphan records in cm status that accumulated across runs.
- **`writeScratch` path-traversal guard** — the integration fixture's scratch-file helper now verifies the resolved path stays inside the per-test scratch directory.
- **`BetterPanel` registry-leak regression** — the first draft only ran `onPanelDispose` from the `onDidDispose` listener. Direct `instance.dispose()` calls (e.g., from a parent disposable container) bypassed the cleanup, leaking entries from subclass static registries. Caught in pre-commit audit before landing.

### Refactored

- **Production migration to PlasticContext** — `extension.ts` and `mcp/server.ts` build their own `PlasticContext` on startup and pass it to `new CliBackend(ctx)`. The dead `setCmWorkspaceRoot` calls are removed; the symbol is retained only for unit-test mocks. `CliBackend`'s 37 internal `execCm` call sites all route through instance methods that pick the context-aware variant when present.
- **MCP `bpscm_clean_stale` / `bpscm_undo_checkout`** — destructive phase delegated to the shared `executeDestructiveRevert`. Tool-specific concerns (CO/CH breakdown reporting, dry-run mode, bulk threshold messaging) stay in the tool handler; backup, audit, and Unity classification move to the shared layer. ~80 lines of MCP-only logic eliminated.
- **`src/mcp/backup.ts` → `src/core/backup.ts`** — was already framework-free, just lived in the wrong directory. Single source of truth for backup creation, listing, and restore.
- **Webview HTML/CSS/JS extraction** — `historyGraphPanel.ts` (1176 → 899 lines) and `codeReviewPanel.ts` (298 → 215 lines) no longer drown in concatenated template literals. The dynamic interpolation stays inline; the static blocks are imported as string constants from sibling files.

### Tests

- Unit test count: 384 → 465 (+81). New test files cover `staleDetection`, `destructiveOps` (21), `context`, `path`, `betterPanel` (9), and the new path-traversal regressions in `backup`.
- Integration test count: 0 → 14 (new tier).
- All tests verified against the local `testEnviroment` Plastic workspace.

## [0.3.0] - 2026-04-06

### Fixed
- `bpscm_file_history`: `cm history --format` rejected `{changeset}`/`{type}` — use `{changesetid}` and drop the (unavailable) type field
- `bpscm_annotate`: parser never matched cm's padded default output — switch to an explicit `--format` with a unit-separator delimiter, correctly populating changeset IDs, authors, and line numbers
- `bpscm_branches`: was routed to the REST backend and failed with "invalid user api token" for local-only workspaces — route `listBranches` to the CLI backend
- `bpscm_clean_stale`: unconditionally reverted all CO files, which could wipe legitimate in-progress edits (Unity opens scenes/assets as CO before the filesystem watcher promotes real edits to CH). CO files are now SHA-256 compared against the base revision; only byte-identical files are reverted
- `bpscm_get_status(detect_stale=true)`: now content-hashes CO files the same way as CH, so `possiblyStale` reflects real content divergence

### Added
- WSL → Windows path translation at the cm execution boundary. MCP clients running under WSL can now pass `/mnt/c/...` paths to any cm-backed tool (history, annotate, diff, etc.); they are rewritten to `C:\...` before handoff to `cm.exe`.

## [0.2.0] - 2026-03-25

### Added
- Moved file diff titles showing old → new filename
- Stale CH file detection via SHA-256 content comparison in MCP clean_stale
- IPC notifications from MCP server to refresh SCM panel on mutations
- CLI-first hybrid fallback for changeset diffs and listings

### Fixed
- Operator precedence bug in cm CLI killed/SIGTERM error handling
- Checkin now allows checkedOut files through filter (external tool edits)
- Robust checkin retry with broader cm rejection pattern matching
- Quick diff fetches base content from sourcePath for moved files
- REST backend propagates diff errors instead of silently returning empty

## [0.1.0] - 2026-03-13

### Added
- Git-like staging with "Staged Changes" and "Changes" resource groups
- Quick diff with inline gutter decorations
- Revert individual file changes
- Branch explorer with create, switch, and delete
- Status bar showing current branch
- Interactive SVG history graph with branch lines
- File history and annotate (blame) views
- Code review lifecycle — create, comment, change status, manage reviewers
- Threaded review comments with tree view filtering
- Merge branches with conflict preview
- Label management on changesets
- Lock rule management (create, list, delete)
- Lock release for file locks
- Workspace auto-detection from `.plastic/` folder
- Workspace update with conflict handling
- SSO auto-login via Unity Plastic desktop client tokens
- MCP server with 14 tools, 3 resources, and 2 prompts
- Standalone MCP mode: `node dist/mcp-server.js --workspace /path`
- Dual backend: REST API (primary) with cm CLI fallback
