# MCP Merge Wrapper — F1–F13 Fix Plan

**Source dispatch list:** `/mnt/c/GitHub/Divine Ambition/DAPrototype/friction-plastic-scm-mcp.md` (2026-05-21 merge session, single real merge surfaced 13 issues).

**Why this matters:** F2 actively lost user code in the source session. Two FILE_CONFLICTs were auto-resolved destination-side and the wrapper returned `conflicts: []`. If the user had committed blind, ~50 lines of dev work on `UnitCommandController.cs` + `EnemyAIController.cs` would have been silently dropped on the merge target.

**Scope of this doc:** Per-issue fix sketches grouped into review checkpoints. No code changes until the plan is approved.

**Verification policy (already chosen):** unit tests + an integration test against `BPSCM_INTEGRATION_WORKSPACE` for each correctness fix. Mocked unit tests alone do not catch CLI-semantics drift (cf. the `-a` flag regression that motivated the integration tier).

---

## Index

| Checkpoint | Issues | Risk | Stop and review? |
|---|---|---|---|
| C1 — Headless guard (foundation, two layers: in-wrapper + Bash hook) | partial F4, partial F5, prevents future regressions on both paths | MEDIUM — touches every cm invocation AND adds a Claude Code hook | **yes, mandatory** |
| C2 — Merge correctness | F1, F2 | BLOCKER — code-loss prevention | **yes, mandatory** |
| C3 — Conflict surface  | F6, F9 | MAJOR — adds new MCP tools | **yes** |
| C4 — Output shape      | F3, F10 | MEDIUM — touches parsers | yes |
| C5 — Missing diff surface | rest of F4 (workcopy diff tool) | LOW | optional |
| C6 — QoL batch         | F7, F8, F11, F12 | LOW | optional |
| C7 — Project-side      | F13 | DA-specific param | optional |

Each checkpoint produces: implementation + new tests + green `npm test` + green `npm run test:integration` (for checkpoints that change CLI invocations). User reviews before the next checkpoint starts.

---

## Type additions (shared across checkpoints)

`src/core/types.ts` — extend the merge result shape so structural information replaces the current "flat string array of grep-matched lines":

```ts
export type MergeConflictResolution =
	| 'source'        // dst overwritten by src
	| 'destination'   // src dropped, dst kept
	| 'threeWay'      // ancestor-based text merge
	| 'manual'        // user-edited mergeResultFile
	| 'unresolved';   // requires caller action

export interface MergeConflictInfo {
	path: string;
	conflictIndex: number;       // cm's --conflict=<idx>
	srcRevSpec: string;          // e.g. revid:1234
	dstRevSpec: string;
	baseRevSpec?: string;        // 3-way ancestor when available
	resolution: MergeConflictResolution;
}

export interface MergeReport {
	canMerge: boolean;
	conflicts: MergeConflictInfo[];
	sourceOnlyChanges: { path: string; type: 'added' | 'changed' | 'deleted' | 'moved' }[];
	directoryOps: string[];      // FSPROT / dir-only entries
	changesetsToMerge: number;   // genuine count, parsed from --machinereadable
	message?: string;            // only populated on cm exit ≠ 0
}

export interface MergeResult {
	changesetId: number;
	conflicts: MergeConflictInfo[];
	autoResolved: MergeConflictInfo[];   // resolution !== 'unresolved'
	mergedPaths: string[];               // every file the merge touched (clean or otherwise)
}
```

Breaking change for the existing `MergeReport.conflicts: string[]` and `MergeResult.conflicts: string[]`. Caller sites:
- `src/mcp/server.ts:531-535` — jsonResult, no compile-time consumers.
- `src/commands/merge.ts` — uses string conflicts to print to output channel. Migrate to read `.path` from the structured form.
- `src/views/historyGraphPanel.ts` — search for any merge UI; expand to use new fields where shown.

Vitest fixture data: capture `cm merge ... --machinereadable` real output for one clean merge, one auto-resolved merge, one unresolved merge against the integration workspace and check the canonical outputs into `test/unit/fixtures/merge/` as the parser's contract.

---

## Checkpoint C1 — Headless guard layer (foundation)

**Motivation:** `src/core/cmCli.ts:243-255` already sets env-level GUI suppressors (`PLASTICSCM_MERGETOOL=none`, `PLASTICSCM_DIFFTOOL=none`, `PLASTIC_NO_GUI=1`). These help but don't cover everything — F5's report ("`cm.exe merge --nointeractiveresolution` still opens mergetool GUI") was filed against a system where the env vars were absent. Inside the wrapper we control the env; outside (e.g. an agent shelling out via Bash) we don't. And env vars don't address arg-level footguns like `cm diff <path>` with no `--format` flag, which spawns the GUI regardless of env.

A centralized **arg-level guard** with three new affordances:

1. **Strip** GUI-spawning patterns. Example: a bare `cm diff <workspaceFile>` with no `--format`/`--xml`/`--symbolic` flag and no revspec is the canonical stall (F4). The guard detects "diff command + no machine-output flag" and either rewrites with `--format=...` or rejects with a clear error.
2. **Inject** required headless flags. Example: any `merge`/`status`/`find`/`history` invocation auto-gets `--machinereadable --fieldseparator="|" --endlineseparator="\n"` if missing. This is belt-and-suspenders for C2's merge fix — even if a future engineer writes a new merge code path and forgets `--machinereadable`, the guard adds it.
3. **Reject** unrecoverable patterns. Example: `cm gui` or any explicit "open GUI" subcommand has no safe rewrite — guard returns a structured error before spawn.

### Policy modes (locked decision)

The same `guardCmArgs` function exposes two policy presets so the two layers behave differently:

```ts
export type GuardPolicy = 'strict' | 'permissive';
export function guardCmArgs(args: string[], policy: GuardPolicy = 'strict'): GuardDecision;
```

- **Strict** (Layer A, in-wrapper): the guard rewrites every known footgun and rejects anything it cannot make safe. We control every backend call, so a missed pattern is a bug to fix, not a user constraint to tolerate. `skipGuard: true` is the escape hatch when needed.
- **Permissive** (Layer B, Bash hook): the guard rewrites only patterns it's certain about. Unrecognized cm invocations pass through with a `[cmGuard] unknown pattern, allowing` log line instead of a reject — agents may have legitimate edge cases (admin commands, ops we haven't catalogued) and we don't want to block them out of the gate. Aggressive rejection in Layer B can be flipped on later via a settings toggle once the rule corpus is mature.

A single rules table, two consumers; the policy mode controls the fall-through verdict on unmatched patterns, not the rules themselves.

**Two layers, one rule set.** A bug surfaced during planning: an agent calling `cm.exe` directly through the Bash tool bypasses the MCP wrapper entirely. The dispatch doc's F4/F5 instances came partly from this path. So the guard ships in two pieces sharing the same rules table:

- **Layer A — in-wrapper:** `cmCli.ts` calls the guard before `spawn` / `execFile`. Catches every backend invocation.
- **Layer B — PreToolUse hook:** a Claude Code hook fires on every `Bash` tool call, scans the command for `cm` / `cm.exe`, and rewrites or rejects via the same guard logic.

Both layers import the same rules table from `src/core/cmGuard.ts`. Layer B is a thin Node CLI wrapper around it.

### Design

New file `src/core/cmGuard.ts`. Pure function, no I/O:

```ts
export interface GuardDecision {
	action: 'pass' | 'rewrite' | 'reject';
	args: string[];          // final args to execute (when action !== 'reject')
	reason?: string;         // human-readable explanation
	addedFlags?: string[];   // for logging — which flags were injected
	strippedFlags?: string[];
}

/** Returns the final args to spawn, or signals rejection. */
export function guardCmArgs(args: string[]): GuardDecision;
```

Subcommand rules table (extend as we discover more):

| Subcommand | Required-for-headless flags | Auto-inject if missing | Reject if missing |
|---|---|---|---|
| `diff` (working-copy form, single non-revspec arg) | `--format=...` OR `--xml` | inject `--format="{path}|{status}"` | — |
| `diff` (revspec1 revspec2 form) | none (cm prints text by default with revspecs) | — | — |
| `merge` (any form) | `--machinereadable`, `--fieldseparator`, `--endlineseparator` | inject all three | — |
| `merge --resolveconflict ...` | `--nointeractiveresolution` | inject | — |
| `status` | `--machinereadable` (for parsing) | inject when caller didn't pass it | — |
| `find` (any object) | `--nototal` (otherwise output has a summary line that breaks parsers) | inject | — |
| `gui`, `wkgui`, `branchexplorer` (any GUI subcommand) | n/a | — | reject |
| `update` interactive prompt | `--silent` or stdin EOF (already handled at spawn level by `child.stdin?.end()`) | — | — |

Rules are conservative: when in doubt, **pass through unchanged + log**. Never break a command we don't fully understand.

`execCm` / `execCmWithContext` / `execCmToFile` call `guardCmArgs` immediately before spawning. Reject → throw `CmGuardRejection` with the reason. Rewrite → log "[cmGuard] rewrote: added X, stripped Y" at debug level.

**Opt-out:** `execCm(args, { skipGuard: true })` for callers that genuinely need the raw form (probably none — but the escape hatch is cheaper than fighting the guard from inside the backend).

### Layer A — in-wrapper integration

`execCm` / `execCmWithContext` / `execCmToFile` call `guardCmArgs` immediately before spawning. Reject → throw `CmGuardRejection` with the reason. Rewrite → log `[cmGuard] rewrote: added X, stripped Y` at debug level.

**Opt-out:** `execCm(args, { skipGuard: true })` for callers that genuinely need the raw form (probably none — but the escape hatch is cheaper than fighting the guard from inside the backend).

### Layer B — Claude Code PreToolUse Bash hook

A separate process invoked by Claude Code before each Bash tool call. Receives the shell command as JSON on stdin, may modify or block it before execution.

**New file `scripts/cmGuardHook.js`** (committed to the BetterSCM repo, distributed alongside the extension):

```js
#!/usr/bin/env node
// Claude Code PreToolUse hook for cm.exe / cm shell invocations.
// Reads the tool input JSON from stdin, scans the Bash `command` field for
// `cm` / `cm.exe` invocations, and either rewrites them headless-safe or
// blocks the call with a clear error.
//
// Uses the same `guardCmArgs` rules table as the in-wrapper guard
// (src/core/cmGuard.ts), compiled to dist/cmGuard.js by the build.
const { guardCmArgs } = require('../dist/cmGuard');
const { parseShellCommand, formatShellCommand } = require('./shellParse');

// ... read stdin, detect `cm` invocations, tokenize, run through guardCmArgs,
//     reassemble, and emit the modified command or a deny verdict per
//     Claude Code's hook protocol.
```

Shell-command parsing is the trickiest part — robust handling of pipes, redirects, env-var prefixes, multi-command `&&` chains. We use a minimal hand-rolled parser that recognizes only the `cm` / `cm.exe` token positions; everything outside the `cm <args>` segment is passed through unchanged. Tests cover the common cases (`PATH=... cm diff foo`, `cm diff foo | tee log`, `cd dir && cm.exe merge ...`).

**Hook registration** is configurable via the installer (`scripts/install-hook.js`). Default scope is **per-user** (`~/.claude/settings.json`) so the hook protects every project on the machine without requiring a per-workspace install. The installer accepts `--project <path>` to write to that workspace's `.claude/settings.json` instead — useful for shared CI machines or for users who want a single project to opt in without affecting other work.

```
node scripts/install-hook.js                          # ~/.claude/settings.json (default)
node scripts/install-hook.js --project /path/to/repo  # <repo>/.claude/settings.json
node scripts/install-hook.js --uninstall              # remove from default scope
node scripts/install-hook.js --uninstall --project … # remove from per-project scope
```

Idempotent — re-running the installer does not duplicate entries; it edits in place. JSON is parsed via a comment-tolerant reader so an existing settings file with `//`-comments survives the round-trip. Both scope files end up with the same snippet:

```jsonc
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "command": "node /mnt/c/GitHub/BetterSCM/scripts/cmGuardHook.js"
      }
    ]
  }
}
```

The README documents the install/uninstall steps and notes that the per-user install is a no-op for Bash commands that don't contain `cm` / `cm.exe`, so the cross-project cost is effectively zero.

**Verdict shape** follows the Claude Code hook protocol:
- `pass` → no output, exit 0 → command runs as typed.
- `rewrite` → emit JSON `{ "modifiedCommand": "..." }` → Claude Code substitutes.
- `reject` → emit JSON `{ "decision": "block", "reason": "..." }` → Claude Code surfaces the reason to the agent.

The agent sees a structured rejection: "your `cm.exe diff <path>` call would have stalled the session by opening the GUI. The wrapper rewrites this to `cm.exe diff <path> --format=...` automatically. If you need text diff against base, use the `bpscm_workcopy_diff` MCP tool instead."

### Tests

**Unit (`test/unit/cmGuard.test.ts`):**

- `diff` rules: `['diff', '/path/to/file.cs']` → action=rewrite, addedFlags includes `--format`; `['diff', 'cs:100', 'cs:101']` → action=pass; `['diff', '/path', '--format=...']` → action=pass (no double-inject).
- `merge` rules: `['merge', 'br:/main', '--to=br:/feat']` → addedFlags includes `--machinereadable`, `--fieldseparator`, `--endlineseparator`; same args with `--machinereadable` already present → action=pass.
- `gui` reject: `['gui']` → action=reject, reason mentions "no headless equivalent".
- `find` injection: `['find', 'branch']` → addedFlags includes `--nototal`.
- Idempotence: feeding the result of `guardCmArgs` back through itself returns action=pass with no further changes (regression guard against double-injection bugs).

**Unit (`test/unit/cmGuardHook.test.ts`):**

- Shell parse: `cm diff foo` → tokens `['diff', 'foo']` extracted at offset N.
- Shell parse: `PATH=/x:/y cm.exe diff foo` → env prefix preserved, args extracted.
- Shell parse: `cd /tmp && cm diff foo | tee log` → `cm diff foo` segment located inside the pipeline; rewrite re-injects without breaking `&&` / `|`.
- Shell parse: `echo "cm diff foo"` (cm-as-quoted-string) → no match (do NOT rewrite text inside quoted strings).
- Hook decision shaping: `pass`/`rewrite`/`reject` produce the right JSON for Claude Code.
- Non-cm Bash commands (e.g. `git status`) → hook is a no-op, exit 0 immediately.

**Integration (`test/integration/cmGuard.test.ts`):**

- Layer A: run `backend.runRawCm(['diff', '<anchorPath>'])` (or equivalent low-level entrypoint) — must NOT stall, must return text output. Without the guard this stalls; with it the rewrite kicks in.
- Layer A: run a real merge through the C2 implementation and assert `--machinereadable` is in the spawned args (use a spawn-spy or wrap `execCm` with an arg-capture hook).
- Layer B: drive the hook end-to-end with a synthetic Claude Code stdin envelope; assert the rewritten command in stdout and that it would not stall.

### Deliverables

- `src/core/cmGuard.ts` — new. Pure logic, no I/O. Compiles to `dist/cmGuard.js`.
- `src/core/cmCli.ts` — call `guardCmArgs` in `execCm`, `execCmWithContext`, and `execCmToFileWithContext` (and the legacy `execCmToFile`). Throw a typed error on reject.
- `scripts/cmGuardHook.js` — Layer B hook entrypoint.
- `scripts/shellParse.js` — minimal shell-command tokenizer used by the hook.
- `scripts/install-hook.js` — idempotent installer that adds the PreToolUse hook to `~/.claude/settings.json`.
- README.md — section "Headless safety hook" with install instructions and opt-out steps.
- `test/unit/cmGuard.test.ts` — new.
- `test/unit/cmGuardHook.test.ts` — new.
- `test/integration/cmGuard.test.ts` — new (covers both layers).
- Logger entries on every rewrite (debug level) so we have an audit trail when something looks off.

**STOP HERE FOR REVIEW.** C1 is foundation work that touches every backend invocation **and adds a Claude Code hook that affects every Bash tool call in any project where it's installed**. The rules table is a design call worth confirming before we lock the guard's behavior, and the hook deployment story (per-user `~/.claude/settings.json` vs. per-project `.claude/settings.json`) deserves an explicit decision. After approval, C2 (the merge fix) builds on top with confidence that both the MCP wrapper and direct-Bash paths will catch any missed flag.

---

## Checkpoint C2 — Merge correctness (F1 + F2)

### F1 — `checkMergeAllowed` preview path

**Current** (`src/core/backendCli.ts:898-912`): runs `cm merge <src> --to=<dst> --preview`. `--preview` does not exist; cm prints its usage banner; the wrapper greps for the substring "conflict" in stderr+stdout and returns help-text fragments as `conflicts[]`.

**Fix:** invoke a real preview command. Two viable approaches; recommend (a):

(a) **Run `cm merge <src> --to=<dst> --machinereadable --fieldseparator="|" --endlineseparator="\n"` without `--merge`.** Plastic emits `FILE_SRC|<path>|<src>|<dst>|<revid>` for changes that would arrive cleanly and `FILE_CONFLICT|<path>|<src>|<dst>|<ancestor>|<idx>` for conflicts. Exit code 0 even when conflicts exist (preview is a dry-run). Parse line-by-line into structured `MergeReport`.

(b) Fall back to `cm find merge --from=<src> --to=<dst>` for changeset-count only, then skip preview's conflict info. Cheaper but loses the BLOCKER's key affordance.

Hard requirement: if `cm.exe` returns an unknown-option / usage-banner error (detect by looking for `Usage:\n` in stderr or `Unexpected option` in stderr), the wrapper **throws** rather than parsing the help text into the response shape. This trap is what made F1 silent.

### F2 — `executeMerge` execute path

**Current** (`src/core/backendCli.ts:921-941`): runs `cm merge <src> --to=<dst> [-c=<comment>]`. Only inspects output for the substring "conflict" when exit code ≠ 0. When `cm merge --merge` auto-resolves with destination-bias the exit is 0 and the wrapper returns `{ changesetId: 0, conflicts: [] }` with no signal that conflicts occurred.

**Fix:** always parse `--machinereadable` output regardless of exit code.

1. Run `cm merge <src> --to=<dst> --merge --automaticresolution=onlyone --machinereadable --fieldseparator="|" --endlineseparator="\n" [-c=<comment>]`.
2. Parse every `FILE_CONFLICT|...` line, every `MERGED|...`/`AUTO_RESOLVED|...` marker emitted by cm, and every `FILE_SRC|...` line that ended up applied.
3. Cross-check against a fresh preview (call `checkMergeAllowed` internally before executing OR re-run preview after merge if cheap) — if preview saw N FILE_CONFLICTs and the post-merge result has fewer in the `mergedPaths` set, throw "conflict count mismatch — wrapper dropped a conflict".
4. Populate `mergedPaths` with every path the merge engine touched, including auto-resolved clean ones. This is what makes F6 detectable downstream.
5. Default `automaticresolution` policy: stay conservative (`onlyone` = resolve only when one side is the unambiguous winner). Document the policy in the tool description so callers know what auto-resolution looks like.

New optional param on `bpscm_merge`:
```ts
mergeStrategy: z.enum(['keepDestination', 'keepSource', 'threeWayAuto', 'manual']).optional()
```
Defaults to `threeWayAuto` (Plastic's standard automatic-merge behavior). `manual` returns the conflict list without invoking auto-resolution at all — the agent then calls the new conflict tools (C2) to resolve interactively. **Never silently destination-bias.**

### Tests for C1

**Unit (`test/unit/`):**
1. `mergeParser.test.ts` — parser for `cm merge --machinereadable` output. Fixtures: clean merge, conflicts-found preview, post-merge with auto-resolved, post-merge with mixed auto-resolved + unresolved, unknown-option error (help banner). Each fixture asserts the exact `MergeReport`/`MergeResult` shape.
2. `mergeBackend.test.ts` — mocks `_execCm`, drives `CliBackend.checkMergeAllowed` / `executeMerge` against each fixture, asserts the structured response. Critically: the unknown-option fixture asserts **throws**, not "returns help fragments".

**Integration (`test/integration/`):**
3. `merge.test.ts` — drives real `cm.exe` against `BPSCM_INTEGRATION_WORKSPACE`. Setup per-test:
   - Create two scratch branches from anchor's HEAD.
   - On branch A, edit the anchor (e.g. append `A change\n`). Checkin.
   - On branch B, edit the same anchor at a non-overlapping line (e.g. prepend `B change\n`). Checkin.
   - Switch back to main, call `checkMergeAllowed(A, B)` — assert `canMerge` reflects whether 3-way text merge succeeds.
   - Force a real conflict by editing the same line on both branches; assert `MergeReport.conflicts` contains 1 entry with `path` matching anchor.
   - Execute merge with `mergeStrategy='manual'`; assert `MergeResult.conflicts` non-empty and `changesetId === 0`.
   - Cleanup branches in `afterEach` (`cm rmbr` and undo any in-flight merge).

The merge integration test is the F2-regression guard — it would have caught the original bug.

### C2 deliverables
- `src/core/types.ts` — extended types.
- `src/core/backend.ts` — interface signature updated.
- `src/core/backendCli.ts` — new merge implementation + machine-readable parser (extracted into `parseMergeOutput` helper for testability).
- `src/core/backendRest.ts` — REST path likely already returns structured data; conform to new types.
- `src/mcp/server.ts:515-542` — schema additions, response shape, updated description.
- `src/commands/merge.ts` — update consumers.
- `test/unit/mergeParser.test.ts` — new.
- `test/unit/mergeBackend.test.ts` — new.
- `test/integration/merge.test.ts` — new.
- Manual repro from the source session in `/mnt/c/GitHub/Divine Ambition/DAPrototype/friction-plastic-scm-mcp.md` re-run mentally against the fix to confirm both observed shapes (F1's help-text-as-conflicts, F2's silent dropped-changes) are now impossible.

**STOP HERE FOR REVIEW.** C2 alone is a significant patch and a release-worthy fix. The remaining checkpoints are quality-of-life on top of correct behavior.

---

## Checkpoint C3 — Conflict surface (F6 + F9)

### F6 — merge-touched files invisible in `bpscm_status`

**Root cause:** Plastic's `cm status` only reports files whose workspace content differs from base after the merge engine ran. If auto-resolution produced "destination-bias clean" the file is not in `cm status` output even though the merge engine touched it.

**Fix paths (use both):**

(a) **MergeResult already exposes `mergedPaths`** (from C1). The `bpscm_status` tool gains an optional `includeRecentMerge: boolean` param. When true and an in-flight merge state exists, status output is augmented with entries from `mergedPaths` not present in the cm-reported change list, flagged as `type: 'mergedClean'`.

(b) **New tool `bpscm_pending_merge_info()`** — returns the most recent merge's full effect on the workspace, including auto-resolved-clean files. Pulls from a persisted file under `.plastic/bpscm/last-merge.json` written by `executeMerge` at the end of a successful run. File is deleted on the next non-merge changeset.

### F9 — no MCP conflict-inspection / resolution surface

Four new MCP tools wrapping native cm:

| Tool | Args | Wraps | Returns |
|---|---|---|---|
| `bpscm_get_merge_contributors` | `path: string` | `cm merge --conflict=<idx> --listcontributors --machinereadable` (resolved via path lookup) | `{ basePath, baseRev, srcPath, srcRev, dstPath, dstRev, mergeStatus }` |
| `bpscm_list_pending_merges` | none | reads `.plastic/bpscm/last-merge.json` + `cm merge --listmergeconflicts` if cm supports it | conflict list with status |
| `bpscm_resolve_conflict` | `path: string`, `resolution: 'src' \| 'dst' \| 'manual'`, `mergeResultFile?: string` | `cm merge --resolveconflict --conflict=<idx> --resolutionoption=<...>` | resolved-conflict-info echo |
| `bpscm_abort_merge` | none | `cm undocheckout <merged paths>` + delete `.plastic/bpscm/last-merge.json` | summary of what was reverted (uses the existing backup infrastructure in `src/core/backup.ts` so user can recover via `bpscm_restore_backup`) |

`bpscm_abort_merge` uses backup-first semantics — never destructive without backup. Reuses the pattern from `bpscm_undo_checkout`.

### Tests for C2

**Unit:**
- `pendingMergeInfo.test.ts` — mocks the persisted file and asserts shape, expiry on subsequent commits, missing-file behavior (empty list, not error).
- `resolveConflict.test.ts` — mocks `_execCm`, asserts the wrapper translates `resolution: 'src'` → `--resolutionoption=src`, surfaces cm errors verbatim.

**Integration:**
- Extend `merge.test.ts` with a "manual resolution path" scenario: set up a conflict, run `bpscm_merge` with `mergeStrategy='manual'`, call `bpscm_get_merge_contributors` and assert all three contributor revspecs resolve via `cm cat`, call `bpscm_resolve_conflict` with `'src'`, assert anchor content matches src branch.
- "abort merge" scenario: set up a conflict, abort, assert workspace returns to pre-merge state and backup directory exists.

**STOP HERE FOR REVIEW.** C3 ships a new MCP surface; want to confirm the tool signatures before locking them in.

---

## Checkpoint C4 — Output shape (F3 + F10)

### F3 — `path` field carries `" True Merge"` / `" False Merge"` suffix

**Root cause** (`src/core/backendCli.ts:1129-1204`): `parseStatusLine` looks at `lastSpace` and `secondLastSpace` to find isDir + path. Plastic's `--machinereadable` format includes a trailing 2-token merge state (`True Merge` / `False Merge`). The parser is splitting the merge state across `isDirStr` and the path tail.

**Fix:** explicit column-aware parser. Plastic's machine-readable format is:
```
<typeCode> <absPath> <isDir:True|False> <mergeBool:True|False> Merge
```
(or no trailing token when not a merge). Tokenize from the right: peel `Merge` (literal), then `True|False` (merge flag), then `True|False` (isDir), then the remainder is the path. Promote merge state into a structured `fromMerge: boolean` on `NormalizedChange`.

```ts
export interface NormalizedChange {
	// ...existing fields...
	fromMerge?: boolean;        // new
	mergeContext?: string;      // new — e.g. "Merge from 1328" when cm exposes it
}
```

`mergeContext` populated only when `cm status` provides a "Merge from N" suffix (some Plastic versions do). When absent, the bool tells the caller this file was touched by the most recent merge.

### F10 — `bpscm_file_history` drops active-branch changesets

**Hypothesis from dispatch doc:** the wrapper formats `cm history --format=...` with a branch filter that excludes feature-branch revisions, OR dedupes by `(revisionId, branch)`.

**Investigation step (do first):** run `cm history Assets/Scripts/EnemyAI/EnemyAIController.cs --format="{changesetid}|{branch}|{owner}|{date}|{comment}"` directly in the integration workspace, compare to current `bpscm_file_history` output. Document the divergence in the impl PR.

**Likely fix:** in `getFileHistory`, drop any branch-name filter passed to `cm find revision`. Use the `{branch}` token straight from cm's output, preserving every value cm provides. If a regex / dedupe lives in the post-processing layer that drops feature-branch revisions, remove it.

**Tests:**
- Unit: fixture with multiple branches reported by cm; assert all branches preserved in `FileHistoryEntry[]`.
- Integration: create a branch off main, modify anchor, checkin. Call `getFileHistory` — assert the branch's revision is present.

---

## Checkpoint C5 — Missing diff surface (residual F4)

C1's guard already covers the "diff stalls" footgun — a bare `cm diff <path>` invocation gets rewritten or rejected at the wrapper level. But there's still a missing MCP-level affordance: agents need a way to get the working-copy-vs-base unified diff for a single file, and no existing tool does that.

### `bpscm_workcopy_diff(path)` MCP tool

Internally:
1. `cm find revision where item='<path>' and revno='cs:cs_id_of_workspace_base' --format='{id}'` → resolve base revid.
2. `cm cat revid:<N> --raw` → stream to a temp file (existing infra in `cmCli.ts`).
3. Read working copy file from disk.
4. Run shell `diff -u <basefile> <workcopy>` (we already shell out for `cm`, adding `diff` is the same shape). On Windows where `diff` isn't standard, fall back to the `diff` package on npm (~30 KB pure JS).
5. Return unified-diff text.

The existing `bpscm_diff` tool (changeset-vs-changeset) takes revspecs, so it's unaffected; the new tool fills the working-copy gap.

### Tests for C5
- Unit: `workcopyDiff.test.ts` — mocks the revid resolution + cat + diff invocation; asserts unified-diff format.
- Integration: modify anchor in fixture, call `bpscm_workcopy_diff(anchorPath)`, assert the diff matches the expected output.

### Documentation pass (covers residual F4 + F5)

Update the MCP tool descriptions to explicitly note: "do not shell out to `cm.exe diff` / `cm.exe merge` directly — the wrapper is the only headless-safe entry point. Direct CLI invocations may spawn GUI windows that block the session." Goes into:
- README.md user-facing docs section.
- The `description` field of `bpscm_merge`, `bpscm_diff`, `bpscm_workcopy_diff` (visible at MCP tool-discovery time).

C1's guard makes this advisory rather than load-bearing — the guard catches the mistake even if the doc is ignored.

---

## Checkpoint C6 — QoL batch (F7 + F8 + F11 + F12)

### F7 — Unity-reimport warning on merge

In `bpscm_merge`'s response, when `mergedPaths.length > 20` OR any path matches `.cs|.shader|.uxml|.asmdef|.hlsl`, append a warning field to the response identical to the one `bpscm_clean_stale` already emits. No new test surface required — just response-shape extension.

### F8 — `bpscm_branches` filters

Add optional params to the existing tool:
```ts
inputSchema: z.object({
	currentOnly: z.boolean().optional(),
	pattern: z.string().optional(),    // substring match on name
	owner: z.string().optional(),
	since: z.string().optional(),      // ISO date; filter by date >= since
})
```

Implementation in `CliBackend.listBranches`: pass `where` clause to `cm find branch` for `currentOnly`/`owner`/`since`; apply `pattern` filter client-side after fetch (cm's pattern syntax is inconsistent across versions).

Default behavior unchanged — only filters when params provided.

### F11 — `bpscm_restore_backup` discoverability

Two options, pick one:
(a) **Change the message text** in tools that emit `backupNote` to say: "Use bpscm_restore_backup (load via `ToolSearch select:mcp__plastic-scm__bpscm_restore_backup` first) to recover."
(b) **Mark `bpscm_restore_backup` as eager-load** (not deferred) so it's available without ToolSearch.

(a) is cheaper, (b) is friendlier — recommend (b). Implementation: look at how `bpscm_undo_checkout` is registered vs `bpscm_restore_backup` in `src/mcp/server.ts` and the manifest; promote `bpscm_restore_backup` to the eager-loaded set.

### F12 — `bpscm_changesets_on_branch`

New MCP tool wrapping `cm find changeset where "branch='<branch>' and changesetid > <since>"`:
```ts
inputSchema: z.object({
	branch: z.string(),
	since: z.number().optional(),
	until: z.number().optional(),
	limit: z.number().optional().default(100),
}),
```
Returns `ChangesetInfo[]` (existing type — `src/core/types.ts:81`).

### Tests for C5
- Unit: filter params for `listBranches`, range params for `changesetsOnBranch`, warning-emission threshold for merge.
- Integration: skip — these are mostly shape changes, parser fixtures cover the parsing surface.

---

## Checkpoint C6 — Project-side (F13)

`protectedPaths` parameter on `bpscm_merge`. If the merge would delete any path matching one of the supplied glob patterns, the wrapper returns a warning OR aborts (configurable). DA-specific because their `docs/` was tracked-then-deleted on main, and the de-tracking silently breaks the `da-codereview` skill.

```ts
inputSchema: z.object({
	// ...existing fields...
	protectedPaths: z.array(z.string()).optional()
		.describe('Glob patterns. If the merge would delete a matching path, warn or abort per protectedPathsAction.'),
	protectedPathsAction: z.enum(['warn', 'abort']).optional().default('warn'),
})
```

Implementation: after the preview parse (C1), check `sourceOnlyChanges` entries with `type: 'deleted'` against the globs. Surface in the response if hit.

### Tests
- Unit: protectedPaths matcher, warn-vs-abort behavior.
- No integration — covered by C1 fixtures.

---

## Risk register

| Risk | Mitigation |
|---|---|
| `cm merge --machinereadable` output format differs between Plastic 11.0.16 (test env) and other versions users have | Fixture corpus captures one version's output; parser is tolerant to extra fields; CI integration test runs against whatever cm version the developer has and would catch a regression. |
| C1 breaking the existing `string[]` shape breaks unpublished consumers I haven't found | Grep before C1 lands: `MergeReport.conflicts\|MergeResult.conflicts`. If a UI consumer exists in `src/views/`, update it in the same patch. |
| Auto-resolution policy change makes `executeMerge` behave differently than today even for clean merges | Document the new default (`threeWayAuto`) prominently in the tool description; keep the response shape backward-compatible by adding `autoResolved: []` rather than removing fields. |
| `cm.exe abort merge` semantics differ — there is no first-class abort | C2's `bpscm_abort_merge` uses backup-first undo, not a hypothetical `cm.exe abort`. The backup infra is the authoritative restore path; we already trust it for `clean_stale`. |
| Integration tests require human-set env var and a real workspace; can't run in CI without that | Same as existing integration tests — opt-in. Document the merge-specific scratch-branch convention (per-test branches, `cm rmbr` in `afterEach`) in `test/integration/README.md`. |
| F10 hypothesis is wrong and the real cause is elsewhere | The plan starts with a manual `cm history` diff against current output before changing code; no risk of "fixing" the wrong thing. |
| C1's Bash hook over-matches and rewrites a legitimate `cm` invocation (e.g. a different `cm` binary unrelated to Plastic) | Hook fires only when the resolved binary path is a known Plastic `cm` (probe via `--version` substring) OR when args start with a known Plastic subcommand verb (`merge`/`status`/`find`/etc.). Falls back to pass-through on uncertainty. |
| Per-user `~/.claude/settings.json` hook install affects projects unrelated to BetterSCM | Hook is a no-op for non-cm Bash commands (`exit 0` fast path). Worst case is a few µs per Bash call. Users can opt out by removing the snippet. |
| Hook protocol changes across Claude Code versions | Pin to the documented hook schema; integration test asserts the JSON envelope shape we read/write. CI runs the test on the project's pinned Claude Code version. |

---

## Approval gate

When this plan is approved, work proceeds in C1 → C2 → ... order with a mandatory user-review stop after C1 and C2. The plan itself is the canonical reference; per-checkpoint impl notes can land as separate docs (`docs/plans/2026-05-21-mcp-merge-fixes-c1-impl.md`, etc.) only if a checkpoint surfaces enough decisions to warrant one. Otherwise the impl lands directly with the code.

Estimated session footprint:
- C1 alone — 1 focused session (~3-4 hours equivalent attention).
- C1+C2 — 2 sessions.
- Full F1–F13 — 4–5 sessions with reviews in between.
