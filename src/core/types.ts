import type { components } from '../api/generated/schema';

// Re-export schema types with shorter names for convenience
export type StatusResponse = components['schemas']['StatusResponse'];
export type StatusChange = components['schemas']['StatusResponse.Change'];
export type StatusChangeType = components['schemas']['StatusChangeType'];
export type WorkspaceResponse = components['schemas']['WorkspaceResponse'];
export type WorkspacesResponse = components['schemas']['WorkspacesResponse'];
export type WorkspaceVersionResponse = components['schemas']['WorkspaceVersionResponse'];
export type BranchModel = components['schemas']['BranchModel'];
export type ChangesetModel = components['schemas']['ChangesetModel'];
export type CheckInRequest = components['schemas']['CheckInRequest'];
export type CheckinResponseModel = components['schemas']['CheckinResponseModel'];
export type LoginRequest = components['schemas']['LoginRequest'];
export type LoginResponse = components['schemas']['LoginResponse'];
export type TreeResponse = components['schemas']['TreeResponse'];
export type TreeEntry = components['schemas']['TreeResponse.TreeEntry'];
export type LabelModel = components['schemas']['LabelModel'];
export type DiffModel = components['schemas']['DiffModel'];
export type CodeReviewModel = components['schemas']['CodeReviewModel'];
export type HistoryModel = components['schemas']['HistoryModel'];
export type DataType = components['schemas']['DataType'];

/**
 * Normalized workspace change with guaranteed non-null fields.
 *
 * `mergeOrigin` is populated only when the caller requested merge-augmented
 * status (`getStatus(showPrivate, { includeRecentMerge: true })`) AND the
 * change was touched by the most recent merge:
 *   - 'mergedAutoResolved' — file was an auto-resolved conflict.
 *   - 'mergedClean'        — file was touched by the merge but cm doesn't
 *                             list it in status (the F6 invisibility case).
 *
 * `fromMerge` reflects the `True|False Merge from <N>` / `False NO_MERGES`
 * suffix that `cm status --machinereadable` appends to every line. True
 * means cm thinks this change came from a merge; `mergeContext` carries
 * the changeset reference when available (e.g. "Merge from 122"). F3 fix.
 */
export interface NormalizedChange {
	path: string;
	changeType: StatusChangeType;
	dataType: 'Directory' | 'File';
	sourcePath?: string;
	revisionGuid?: string;
	oldRevisionId?: number;
	mergeOrigin?: 'mergedAutoResolved' | 'mergedClean';
	fromMerge?: boolean;
	mergeContext?: string;
}

/**
 * Normalize a raw StatusResponse.Change into a NormalizedChange.
 */
export function normalizeChange(change: StatusChange): NormalizedChange | undefined {
	if (!change.path || !change.changeType) return undefined;
	return {
		path: change.path,
		changeType: change.changeType,
		dataType: change.dataType === 'Dir' ? 'Directory' : 'File',
		sourcePath: change.sourcePath ?? undefined,
		revisionGuid: change.oldContentOnUVCS
			? undefined // UVCS doesn't provide revision GUID directly
			: change.newContentOnCloudWorkspace?.revisionGuid,
		oldRevisionId: change.oldContentOnUVCS?.revisionId ?? undefined,
	};
}

/**
 * Backend-neutral result types. Decoupled from REST API schema and cm CLI output.
 */

/** Workspace status containing all pending changes. */
export interface StatusResult {
	changes: NormalizedChange[];
}

/** Result of a successful checkin operation. */
export interface CheckinResult {
	changesetId: number;
	branchName: string;
}

/** Branch metadata from the repository. */
export interface BranchInfo {
	id: number;
	name: string;
	owner: string;
	date: string;
	comment?: string;
	isMain: boolean;
	headChangeset?: number;
	changesetsCount?: number;
}

/** A single changeset (commit) in the repository history. */
export interface ChangesetInfo {
	id: number;
	branch: string;
	owner: string;
	date: string;
	comment?: string;
	parent: number;
	guid?: string;
}

/** A file affected by a changeset diff. */
export interface ChangesetDiffItem {
	path: string;
	type: 'added' | 'changed' | 'deleted' | 'moved';
	/** True if the entry is a directory — UI should skip diff click and show folder icon. */
	isDirectory?: boolean;
}

/** Result of a workspace update operation. */
export interface UpdateResult {
	updatedFiles: number;
	conflicts: string[];
}

// ── Phase 4: Code Reviews ──────────────────────────────────────────

export type ReviewStatus = 'Under review' | 'Reviewed' | 'Rework required';

/** Full metadata for a code review. */
export interface CodeReviewInfo {
	id: number;
	title: string;
	description?: string;
	status: ReviewStatus;
	owner: string;
	assignee?: string;
	created: string;
	modified: string;
	targetType: 'Branch' | 'Changeset' | 'Label';
	targetSpec?: string;
	targetId: number;
	commentsCount: number;
	repositoryName?: string;
	reviewers: ReviewerInfo[];
}

/** A reviewer assigned to a code review. */
export interface ReviewerInfo {
	name: string;
	status: ReviewStatus;
	isGroup: boolean;
}

export type ReviewCommentType =
	| 'Comment' | 'Change' | 'Question' | 'Conversation'
	| 'StatusUnderReview' | 'StatusReworkRequired' | 'StatusReviewed';

/** A comment on a code review, optionally anchored to a file and line. */
export interface ReviewCommentInfo {
	id: number;
	owner: string;
	text: string;
	type: ReviewCommentType;
	timestamp: string;
	parentCommentId?: number;
	itemName?: string;
	locationSpec?: string;
}

/** A review comment resolved to a concrete file path and line number. */
export interface ResolvedComment {
	id: number;
	owner: string;
	text: string;
	type: ReviewCommentType;
	timestamp: string;
	filePath: string;
	lineNumber: number;
	/** Revision ID for fetching content when file doesn't exist locally */
	revisionId?: number;
}

/** Parameters for creating a new code review. */
export interface CreateReviewParams {
	title: string;
	targetType: 'Branch' | 'Changeset' | 'Label';
	targetId: number;
	targetSpec?: string;
	description?: string;
	reviewers?: string[];
}

/** Parameters for adding a comment to a code review. */
export interface CreateCommentParams {
	reviewId: number;
	text: string;
	parentCommentId?: number;
}

// ── Phase 5: Labels, Merges, History, Locks ─────────────────────────

/** A label (tag) attached to a changeset. */
export interface LabelInfo {
	id: number;
	name: string;
	comment?: string;
	owner: string;
	date: string;
	changesetId: number;
	branch?: string;
}

/** Parameters for creating a new label. */
export interface CreateLabelParams {
	name: string;
	changesetId: number;
	comment?: string;
}

/** A single entry in a file's revision history. */
export interface FileHistoryEntry {
	revisionId: number;
	changesetId: number;
	branch: string;
	owner: string;
	date: string;
	comment?: string;
	type: 'added' | 'changed' | 'deleted' | 'moved';
}

/** Per-line blame/annotate information linking a line to its last-modifying changeset. */
export interface BlameLine {
	lineNumber: number;
	content: string;
	revisionId: number;
	changesetId: number;
	author: string;
	date: string;
	comment?: string;
}

/**
 * How a merge conflict was resolved. Populated by `executeMerge`; in a
 * preview (`checkMergeAllowed`) every conflict has `resolution: 'unresolved'`
 * since the merge engine hasn't run.
 *
 *   - 'source'      — destination overwritten by source.
 *   - 'destination' — source dropped, destination kept.
 *   - 'threeWay'    — Plastic produced merged content via 3-way text merge.
 *   - 'manual'      — caller resolved via mergeResultFile.
 *   - 'unresolved'  — conflict still requires action (only valid in preview,
 *                      or in execute when `mergeStrategy='manual'`).
 */
export type MergeConflictResolution =
	| 'source'
	| 'destination'
	| 'threeWay'
	| 'manual'
	| 'unresolved';

/**
 * A single conflict surfaced by Plastic's merge engine. The shape covers
 * both preview and post-execute callers — see `resolution` for which case.
 *
 * `srcRevSpec` / `dstRevSpec` / `baseRevSpec` are the three contributors:
 * source-branch tip, destination-branch tip, and common ancestor. Values are
 * Plastic changeset references (`cs:N` form) when known; `baseRevSpec` is
 * undefined when cm doesn't report an ancestor (e.g. cherry-pick merges).
 */
export interface MergeConflictInfo {
	path: string;
	/** cm's `--conflict=<idx>` value, for downstream `bpscm_resolve_conflict` calls. */
	conflictIndex: number;
	srcRevSpec: string;
	dstRevSpec: string;
	baseRevSpec?: string;
	resolution: MergeConflictResolution;
	/**
	 * F24 (D3, 0.7.0): true when the wholesale-take (`keepSource` /
	 * `keepDestination`) dropped a side that had real changes compared to
	 * the common ancestor. Helps callers spot "we silently discarded the
	 * 897-branch HasSingleton guards" without a manual cm cat round-trip.
	 *
	 * Computed conservatively: any `keepSource` / `keepDestination` autoResolve
	 * with a `baseRevSpec` that differs from the discarded side's revspec
	 * marks this true. When unknown (no baseRevSpec, or the parser couldn't
	 * tell), the field is omitted entirely.
	 */
	discardedSideHasDelta?: boolean;
}

/**
 * Result of a merge preview (dry-run) check.
 *
 * Replaces the v0.4.x flat `string[]` conflicts with structured `MergeConflictInfo`,
 * and adds three side-channels the parser surfaces from `cm merge --machinereadable`
 * output:
 *
 *   - `sourceOnlyChanges` — files that would arrive cleanly from src (FILE_SRC lines).
 *   - `directoryOps`      — directory adds/moves/removes (APPLY|DIR_*, FSPROT lines).
 *   - `changesetsToMerge` — number of changesets cm would walk to apply the merge.
 *
 * `message` is populated only on cm exit ≠ 0 with a non-help-text error.
 */
export interface MergeReport {
	canMerge: boolean;
	conflicts: MergeConflictInfo[];
	sourceOnlyChanges: { path: string; type: 'added' | 'changed' | 'deleted' | 'moved' }[];
	directoryOps: string[];
	changesetsToMerge: number;
	message?: string;
}

/**
 * Result of an executed merge operation.
 *
 * `conflicts` are unresolved conflicts requiring caller action (only non-empty
 * in `mergeStrategy='manual'`). `autoResolved` are conflicts the merge engine
 * handled per the selected strategy — surfaced separately so the caller can
 * audit what direction each was resolved in (F6: merge-touched files invisible
 * in `cm status` after destination-bias auto-resolution).
 *
 * `mergedPaths` lists EVERY file the merge engine touched — clean adds,
 * 3-way text merges, auto-resolved conflicts, the lot. This is the
 * authoritative answer to "what did this merge change?" because `cm status`
 * post-merge does not always surface destination-bias resolutions.
 */
export interface MergeResult {
	changesetId: number;
	conflicts: MergeConflictInfo[];
	autoResolved: MergeConflictInfo[];
	mergedPaths: string[];
	/**
	 * Populated when the merge touched Unity-reimport-triggering extensions
	 * (.cs / .shader / .compute / .mat / .asset + the Unity-critical set) OR
	 * exceeded the bulk threshold. F7 — moved from the MCP handler into the
	 * backend in 0.5.2 so the VS Code merge command also surfaces the warning.
	 */
	unityReimportWarning?: string;
	/**
	 * Paths the merge would have deleted that match a `protectedPaths` glob
	 * supplied to `executeMerge`. F13 — moved from the MCP handler into the
	 * backend in 0.5.2 so VS Code and MCP callers see consistent behavior.
	 */
	protectedPathsViolations?: string[];
	/**
	 * True when the merge was refused before execute (currently the
	 * `protectedPaths` + `protectedPathsAction='abort'` path). When set,
	 * `changesetId` is 0 and `mergedPaths` is empty.
	 */
	aborted?: boolean;
	/** Human-readable explanation when `aborted: true`. */
	abortReason?: string;
	/**
	 * Post-merge workspace base state — F23 (D1, 0.7.0). After a successful
	 * merge into the current branch, Plastic's `cm merge` creates the
	 * merge changeset on the server but leaves the workspace's configured
	 * changeset pointing at the pre-merge base. The next checkin then
	 * errors with MERGE_NEEDED. `executeMerge` now follows up with
	 * `cm update` and reports the outcome:
	 *
	 *   - `'advanced'`            — workspace base advanced to `changesetId`.
	 *   - `'hybrid-needs-update'` — merge committed but base didn't advance.
	 *                                Caller should either run the Plastic
	 *                                GUI's "Update Workspace" OR re-invoke
	 *                                `cm update . --changeset=<changesetId>`
	 *                                manually. F23 root cause.
	 *   - `'not-applicable'`      — workspace is on a different branch; the
	 *                                wrapper doesn't touch its base.
	 *   - `'unknown'`             — couldn't determine the post-update state
	 *                                (cm wi failed; rare).
	 */
	workspaceState?: 'advanced' | 'hybrid-needs-update' | 'not-applicable' | 'unknown';
	/**
	 * Human-readable warning surfaced when `workspaceState === 'hybrid-needs-update'`.
	 * Tells the caller the next checkin will throw MERGE_NEEDED until the
	 * workspace base is advanced manually.
	 */
	workspaceStateWarning?: string;
	/**
	 * F24 (D3, 0.7.0): populated when `mergeStrategy` was `keepSource` or
	 * `keepDestination` AND at least one `autoResolved` entry has
	 * `discardedSideHasDelta: true` (i.e. the dropped side had real changes
	 * vs the ancestor). The exact wording lists the count + a hint to
	 * inspect with `bpscm_workcopy_diff(path, against: 'mergeDst' | 'mergeSrc')`
	 * post-merge. Absent when the wholesale-take didn't drop anything
	 * meaningful, or when strategy was threeWayAuto/manual.
	 */
	discardedSideWarning?: string;
	/**
	 * F17 (D4, 0.7.0): per-file hunk-level resolution decisions captured
	 * from cm merge `--printcontributors`. Keyed by the path's normalized
	 * server-relative form (matches MergeConflictInfo.path). Empty `[]`
	 * when cm reported no per-hunk data for that path. Field absent
	 * entirely when no --printcontributors output was parsed.
	 */
	mergeHunksByPath?: Record<string, MergeHunk[]>;
}

/**
 * Optional preflight knobs accepted by `executeMerge`. Centralises features
 * that 0.5.0–0.5.2 originally lived only in the MCP server's handler so the
 * VS Code merge command and any future caller get them for free.
 */
export interface ExecuteMergeOptions {
	/**
	 * F13 — glob patterns. If the merge would delete a matching path, the
	 * result carries `protectedPathsViolations`. With
	 * `protectedPathsAction: 'abort'`, the merge is refused before execute
	 * and `aborted: true` is set instead.
	 */
	protectedPaths?: string[];
	protectedPathsAction?: 'warn' | 'abort';
}

/**
 * Auto-resolution policy passed to `executeMerge`.
 *
 *   - 'keepSource'       → `cm merge --keepsource`. Source side taken wholesale
 *                          on every text conflict. NO mergetool spawn. Executes
 *                          unconditionally.
 *   - 'keepDestination'  → `cm merge --keepdestination`. Destination side taken
 *                          wholesale. NO mergetool spawn. Executes unconditionally.
 *   - 'threeWayAuto'     → preview-first. If any conflict exists, returns it as
 *                          `MergeResult.conflicts` WITHOUT executing the merge.
 *                          Only commits when preview is conflict-free, in which
 *                          case Plastic's standard 3-way path runs cleanly.
 *   - 'manual'           → preview-first, semantically identical to threeWayAuto
 *                          but signals caller intent. Will gain distinct
 *                          behavior once C3's conflict-resolution tools land.
 *
 * Why threeWayAuto is preview-first (not "attempt 3-way merge"):
 *   Plastic's `cm merge` ALWAYS spawns the externally-registered mergetool
 *   from client.conf on unresolvable conflicts — `--nointeractiveresolution`
 *   only blocks cm's own in-process prompts, not the mergetool launch. We
 *   have no portable way to suppress that. The only safe headless approach
 *   is to refuse to execute when a conflict would force the spawn.
 *
 * Default is `threeWayAuto`. F2 (silently-dropped conflicts on auto-resolution)
 * is fixed by surfacing every conflict regardless of strategy.
 */
export type MergeStrategy = 'keepSource' | 'keepDestination' | 'threeWayAuto' | 'manual';

/**
 * A single merge link between two changesets, as reported by `cm find merge`.
 * `src` is the tip changeset that was merged in; `dst` is the changeset
 * created on the destination branch as a result of the merge.
 */
export interface MergeLink {
	src: number;
	dst: number;
}

/**
 * Result of `getPendingMergeStatus`. Surfaces both the canonical pending-merge
 * record (when `executeMerge` wrote one) AND any "untracked merge state" left
 * over in the workspace — files that `cm status` reports as `fromMerge: true`
 * without a corresponding `.plastic/bpscm/last-merge.json`. F14 fix (0.5.2).
 */
export interface PendingMergeStatus {
	/** The persisted record from `.plastic/bpscm/last-merge.json`, or undefined. */
	record?: import('./pendingMergeStore').PendingMergeRecord;
	/**
	 * Workspace files cm reports as merge-touched (suffix "Merge from N") that
	 * the wrapper has no record for. Populated only when `record` is undefined
	 * AND such files exist — i.e. the workspace has untracked merge state.
	 */
	untrackedMergeFiles?: string[];
}

/**
 * F17 (D4, 0.7.0): a single hunk-level resolution decision from cm merge
 * `--printcontributors` output. Captured during executeMerge and persisted
 * into `.plastic/bpscm/last-merge.json` so callers can inspect per-line
 * decisions after the merge committed — without re-running cm or doing a
 * manual visual diff against both contributors.
 *
 *   - `lineStart` / `lineEnd` — 1-based inclusive line range in the final
 *     merged file. cm sometimes reports only `lineStart` (single-line hunk);
 *     in that case `lineEnd === lineStart`.
 *   - `source` — which contributor the engine kept for this hunk:
 *       'src'    — took source-branch lines wholesale
 *       'dst'    — kept destination-branch lines
 *       'merged' — Plastic's 3-way text engine produced new content
 *       'base'   — both sides removed the lines; kept ancestor (rare)
 *       'unknown'— cm reported a marker we didn't recognise
 */
export interface MergeHunk {
	lineStart: number;
	lineEnd: number;
	source: 'src' | 'dst' | 'merged' | 'base' | 'unknown';
	/** Verbatim contributor token from cm's output, for debugging when source='unknown'. */
	rawSource?: string;
}

/**
 * Structured contributor info for a single merge conflict, returned by
 * `bpscm_get_merge_contributors`. Derived from the persisted last-merge
 * record; callers can use `getFileContent(revspec)` to fetch the actual
 * file bytes for any of the three sides.
 */
export interface MergeContributors {
	path: string;
	srcRevSpec: string;
	dstRevSpec: string;
	baseRevSpec?: string;
	resolution: MergeConflictResolution;
	/** True when this conflict is still unresolved per the persisted record. */
	pending: boolean;
}

/**
 * What `bpscm_workcopy_diff` compares against. F17 fix (0.5.2): adds
 * mergeSrc / mergeDst so callers can see exactly which lines came from
 * each merge contributor after an auto-resolved merge.
 *
 *   - 'base'      — workcopy vs the workspace's base revision (default,
 *                   pre-0.5.2 behavior — answers "what did I change locally?").
 *   - 'mergeSrc'  — workcopy vs the src-side revspec from last-merge.json
 *                   (answers "what src-side changes are NOT in my workcopy?").
 *   - 'mergeDst'  — workcopy vs the dst-side revspec from last-merge.json
 *                   (answers "what dst-side changes did the merge keep / drop?").
 *
 * mergeSrc/mergeDst require a tracked pending merge — the path must appear
 * in conflicts[] or autoResolved[] of `.plastic/bpscm/last-merge.json`.
 */
export type WorkcopyDiffAgainst = 'base' | 'mergeSrc' | 'mergeDst';

/**
 * Result of `bpscm_workcopy_diff`. Unified-diff text comparing a file's
 * working copy to its base revision (or a merge contributor). Mirrors
 * what `git diff <path>` would produce. C5 + F17.
 */
export interface WorkcopyDiff {
	/** Workspace-relative path that was diffed. */
	path: string;
	/** Which contributor the workcopy was compared against. */
	against: WorkcopyDiffAgainst;
	/** True when no diff was produced because the file is byte-identical to the comparison side. */
	unchanged: boolean;
	/** True when the file is detected as binary; diff text is empty in this case. */
	isBinary: boolean;
	/** Unified-diff text (empty when unchanged or isBinary). */
	diff: string;
	/** Size of the workspace file in bytes. */
	workcopyBytes: number;
	/** Size of the comparison-side revision in bytes. */
	comparisonBytes: number;
	/** Revspec used for the comparison side when `against !== 'base'`. */
	comparisonRevSpec?: string;
}

/**
 * Result of `bpscm_abort_merge`. Aborts a merge by creating a subtractive
 * revert changeset on the destination branch, which removes the merge's
 * effect without rewriting history. The backup directory uses the same
 * shape as `bpscm_clean_stale` / `bpscm_undo_checkout` so recovery via
 * `bpscm_restore_backup` works identically.
 */
export interface AbortMergeResult {
	revertedChangesetId: number;     // 0 if there was nothing committed to revert
	revertingChangesetId: number;    // the subtractive-merge changeset created (0 = none made)
	mergedPathsRestored: string[];   // paths that returned to their pre-merge state
	backupDir?: string;              // present when a backup was written
	note: string;                    // human-readable summary
}

/**
 * Result of `bpscm_clear_uncommitted_merge` — D2 / F18 (0.7.0).
 *
 * Targets the gap that `bpscm_abort_merge` left: when the workspace has a
 * pending merge with no committed changeset yet (e.g. v0.4 orphan state, or
 * a workspace-merge mode that didn't commit), `abortMerge` errors with
 * "No pending merge to abort" because it looks for a tracking record.
 * `bpscm_undo_checkout` refuses AD (merge-added) files per safety guard.
 * Without this tool, the only recovery is `cm.exe unco . -a --dependencies`
 * from a shell — which the C1 headless guard catches but is otherwise
 * un-discoverable.
 *
 *   - `cleared` — true when the wrapper detected merge state and ran the
 *     wholesale `cm unco . -a --dependencies` to revert it.
 *   - `previewOnly` — true when the call was a dry-run (no `confirm_bulk`).
 *     Returned counts + sample paths but did NOT touch the workspace.
 *   - `revertedCount` — number of files cm reported as reverted.
 *   - `samplePaths` — first ~10 paths that would be / were reverted, for the UI.
 *   - `hadRecord` — true if `.plastic/bpscm/last-merge.json` existed and was
 *     cleared as part of this call.
 *   - `hadUntrackedMergeFiles` — true if `cm status` reported `fromMerge=true`
 *     paths (the v0.4-orphan / external-merge case).
 *   - `note` — human-readable summary suitable for a toast.
 */
export interface ClearUncommittedMergeResult {
	cleared: boolean;
	previewOnly: boolean;
	revertedCount: number;
	samplePaths: string[];
	hadRecord: boolean;
	hadUntrackedMergeFiles: boolean;
	note: string;
}

// ── Phase 5: Locks ──────────────────────────────────────────────────

export type LockStatus = 'Retained' | 'Locked';

export interface LockRuleInfo {
	name: string;
	/** Glob pattern for files to lock (e.g. "*.psd", "Assets/Art/**") */
	rules: string;
	/** Branch where locks apply */
	targetBranch: string;
	/** Branches excluded from locking */
	excludedBranches: string[];
	/** Branches that receive exclusive locks */
	destinationBranches: string[];
}

/**
 * An active lock on a specific item in the repository.
 *
 * Returned by `backend.listLocks()`. Shape merges the REST `LockModel` schema
 * with the subset of fields that `cm lock list` produces. The REST-only
 * fields are optional so a CLI-backed listLocks can return the fields it
 * actually has without forcing fake defaults.
 *
 *   - `itemId` / `owner` / `date` / `name` (path) — always populated.
 *   - `branch` — populated when the CLI / REST reports it (it does in both today).
 *   - `id` / `holderBranchName` / `destinationBranchName` / etc. — REST only.
 *
 * P5 (0.5.3): the type was originally REST-shaped because the OpenAPI spec
 * has only DELETE /locks; the GET capability is added via `cm lock list` in
 * the CLI backend, which doesn't surface the holder/destination IDs.
 */
export interface LockInfo {
	itemId: number;
	name: string;
	owner: string;
	date: string;
	branch?: string;
	status?: LockStatus;
	// REST-only fields (LockModel from the OpenAPI schema):
	id?: string;
	holderBranchName?: string;
	holderBranchId?: number;
	destinationBranchName?: string;
	destinationBranchId?: number;
}

/** Thrown when a backend does not support a particular operation. */
export class NotSupportedError extends Error {
	constructor(operation: string, backend: string) {
		super(`"${operation}" is not supported by the ${backend} backend`);
		this.name = 'NotSupportedError';
	}
}
