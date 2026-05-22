import { log } from '../util/logger';
import type {
	StatusResult, CheckinResult, BranchInfo, ChangesetInfo, ChangesetDiffItem,
	UpdateResult, CodeReviewInfo, ReviewCommentInfo, ReviewerInfo,
	CreateReviewParams, CreateCommentParams, ReviewStatus,
	LabelInfo, CreateLabelParams, FileHistoryEntry, BlameLine,
	MergeReport, MergeResult, MergeLink, MergeStrategy, MergeContributors, AbortMergeResult,
	ExecuteMergeOptions,
	WorkcopyDiff, WorkcopyDiffAgainst, PendingMergeStatus,
	LockRuleInfo, LockInfo,
} from './types';

/**
 * Contract for all workspace operations.
 * CLI and REST backends implement this interface.
 */
export interface PlasticBackend {
	readonly name: string;

	// ── Workspace status & checkin ───────────────────────────────────

	/** Retrieve pending workspace changes, optionally including private (untracked) files. */
	/**
	 * Get pending workspace changes.
	 *
	 * `options.includeRecentMerge=true` augments the result with files touched
	 * by the most recent merge that cm omits from status output (F6 fix —
	 * destination-bias auto-resolved files are otherwise invisible).
	 */
	getStatus(showPrivate: boolean, options?: { includeRecentMerge?: boolean }): Promise<StatusResult>;
	/** Return the current branch name, or undefined if it cannot be determined. */
	getCurrentBranch(): Promise<string | undefined>;
	/**
	 * Return the workspace's current changeset id (HEAD), or undefined if it
	 * cannot be determined. B3 — replaces the implicit-0 default in callers
	 * that previously defaulted to "latest" but were actually using cs:0.
	 */
	getCurrentChangesetId(): Promise<number | undefined>;
	/** Check in the given file paths with a commit comment. */
	checkin(paths: string[], comment: string): Promise<CheckinResult>;
	/** Fetch raw file content for a revision specifier (e.g. "revid:123" or "serverpath:/foo#cs:5"). */
	getFileContent(revSpec: string): Promise<Uint8Array | undefined>;

	// ── Branch operations ────────────────────────────────────────────

	/**
	 * List branches in the repository, optionally filtered (F8).
	 *
	 * Filters:
	 *   - `currentOnly` — return only the active workspace branch.
	 *   - `pattern`     — case-insensitive substring match against branch name.
	 *   - `owner`       — exact match against branch owner (e.g. "alice@org").
	 *   - `since`       — ISO date; only branches whose `date` is >= this value.
	 */
	listBranches(options?: { currentOnly?: boolean; pattern?: string; owner?: string; since?: string }): Promise<BranchInfo[]>;
	/** Create a new branch from the current head. */
	createBranch(name: string, comment?: string): Promise<BranchInfo>;
	/** Delete a branch by its numeric ID. */
	deleteBranch(branchId: number): Promise<void>;
	/** Switch the workspace to a different branch. */
	switchBranch(branchName: string): Promise<void>;

	// ── Changeset history & workspace update ─────────────────────────

	/** List changesets, optionally filtered by branch and limited in count. */
	listChangesets(branchName?: string, limit?: number): Promise<ChangesetInfo[]>;
	/**
	 * Range query for changesets on a specific branch (F12). Useful for merge-review
	 * audits: "what landed between cs:N (last sync) and cs:M (this PR)?".
	 * `since` / `until` are inclusive bounds on changesetid.
	 */
	listChangesetsOnBranch(
		branch: string,
		options?: { since?: number; until?: number; limit?: number },
	): Promise<ChangesetInfo[]>;
	/**
	 * List merge links (src → dst changeset) across the repository. Used by the
	 * history graph to draw merge edges in addition to parent edges.
	 */
	listMerges(): Promise<MergeLink[]>;
	/** Get the list of files changed between a changeset and its parent. */
	getChangesetDiff(changesetId: number, parentId: number): Promise<ChangesetDiffItem[]>;
	/**
	 * Find changeset IDs that touched any path matching the given pattern.
	 * Pattern is a substring matched case-insensitively against the full
	 * serverpath of each revision (e.g. "AttackSystem" matches both
	 * "/Scripts/AttackSystem.cs" and "/Systems/AttackSystem/Config.cs").
	 * Used by the graph view's file-scoped history filter.
	 */
	findChangesetsTouchingPath(pathOrPaths: string | string[]): Promise<ChangesetInfo[]>;
	/** Update the workspace to the latest server state. */
	/**
	 * Update workspace to the latest. Y3 (0.5.3): accepts an optional progress
	 * callback fired once per file as cm emits update lines. CLI backend
	 * streams the underlying `cm update` output; REST backend ignores the
	 * callback and waits for the call to resolve (no streaming API).
	 */
	updateWorkspace(onProgress?: (path: string, processed: number) => void): Promise<UpdateResult>;

	// ── Code reviews ─────────────────────────────────────────────────

	/** List code reviews with an optional filter. */
	listCodeReviews(filter?: 'all' | 'assignedToMe' | 'createdByMe' | 'pending'): Promise<CodeReviewInfo[]>;
	/** Get a single code review by ID. */
	getCodeReview(id: number): Promise<CodeReviewInfo>;
	/** Create a new code review targeting a branch or changeset. */
	createCodeReview(params: CreateReviewParams): Promise<CodeReviewInfo>;
	/** Delete a code review by ID. */
	deleteCodeReview(id: number): Promise<void>;
	/** Update the overall status of a code review. */
	updateCodeReviewStatus(id: number, status: ReviewStatus): Promise<void>;
	/** Get all comments on a code review. */
	getReviewComments(reviewId: number): Promise<ReviewCommentInfo[]>;
	/** Add a comment to a code review. */
	addReviewComment(params: CreateCommentParams): Promise<ReviewCommentInfo>;
	/** Get the list of reviewers assigned to a code review. */
	getReviewers(reviewId: number): Promise<ReviewerInfo[]>;
	/** Assign reviewers to a code review. */
	addReviewers(reviewId: number, reviewers: string[]): Promise<void>;
	/** Remove a reviewer from a code review. */
	removeReviewer(reviewId: number, reviewer: string): Promise<void>;
	/** Update a specific reviewer's status on a code review. */
	updateReviewerStatus(reviewId: number, reviewer: string, status: ReviewStatus): Promise<void>;

	// ── Review comment resolution ────────────────────────────────────

	/** Resolve revision IDs to their file paths for positioning review comments. */
	resolveRevisionPaths(revisionIds: number[]): Promise<Map<number, string>>;

	// ── Labels ───────────────────────────────────────────────────────

	/** List all labels in the repository. */
	listLabels(): Promise<LabelInfo[]>;
	/** Create a label on a specific changeset. */
	createLabel(params: CreateLabelParams): Promise<LabelInfo>;
	/** Delete a label by ID. */
	deleteLabel(id: number): Promise<void>;

	// ── File history & annotate ──────────────────────────────────────

	/** Get the revision history for a single file. */
	getFileHistory(path: string): Promise<FileHistoryEntry[]>;
	/** Get per-line blame/annotate information for a file. */
	getBlame(path: string): Promise<BlameLine[]>;

	// ── Undo & source control ────────────────────────────────────────

	/** Revert checked-out files to their base revision. */
	undoCheckout(paths: string[]): Promise<string[]>;
	/** Add private (untracked) files to source control so they can be checked in. */
	addToSourceControl(paths: string[]): Promise<string[]>;
	/** Mark controlled files for deletion (cm remove). Required for locally-deleted files before checkin. */
	removeFromSourceControl(paths: string[]): Promise<string[]>;
	/** Fetch the base (server) revision content of a file for backup purposes. */
	getBaseRevisionContent(path: string): Promise<Buffer | null>;

	/**
	 * Headless-safe working-copy diff. Compares the file at `path` against its
	 * base revision (the one the workspace was loaded at) and returns the
	 * unified-diff text. Mirrors `git diff <path>` shape.
	 *
	 * Why this exists (C5): C1's guard rewrites/rejects bare `cm diff <path>`
	 * working-copy invocations because Plastic's CLI spawns the configured
	 * diff tool by default. This method is the headless replacement —
	 * agents should call `bpscm_workcopy_diff` instead of shelling out.
	 */
	getWorkcopyDiff(path: string, against?: WorkcopyDiffAgainst): Promise<WorkcopyDiff>;

	// ── Merges ───────────────────────────────────────────────────────

	/**
	 * Preview a merge to check for conflicts without executing it.
	 * Returns structured `MergeReport`; never returns help-text fragments as
	 * conflicts (F1 regression guard — see docs/plans/2026-05-21-mcp-merge-fixes.md).
	 */
	checkMergeAllowed(sourceBranch: string, targetBranch: string): Promise<MergeReport>;
	/**
	 * Execute a merge from source to target branch.
	 *
	 * `strategy` selects how auto-resolvable conflicts are handled:
	 *   - 'threeWayAuto' (default) — Plastic's standard 3-way text merge.
	 *   - 'keepSource' / 'keepDestination' — take that side wholesale.
	 *   - 'manual' — do not auto-resolve; return conflicts for caller to handle
	 *     via the C3 conflict surface (bpscm_resolve_conflict).
	 *
	 * Surfaces every conflict regardless of strategy (F2 regression guard).
	 */
	executeMerge(
		sourceBranch: string,
		targetBranch: string,
		comment?: string,
		strategy?: MergeStrategy,
		options?: ExecuteMergeOptions,
	): Promise<MergeResult>;

	/**
	 * Read the most recent persisted merge record (the one a successful
	 * `executeMerge` writes to `.plastic/bpscm/last-merge.json`). Returns
	 * undefined when no record exists — never throws. CLI-backend only;
	 * the REST backend returns undefined since the record is local state.
	 */
	getPendingMerge(): Promise<import('./pendingMergeStore').PendingMergeRecord | undefined>;

	/**
	 * Richer variant of `getPendingMerge` that ALSO detects "workspace has
	 * merge state but no record" — F14 (0.5.2). Returns the record when
	 * present, plus an `untrackedMergeFiles` list when cm status reports
	 * `fromMerge: true` paths that the wrapper has no record for. VS Code
	 * commands and MCP tools both consume this so the merge-status surface
	 * stays consistent.
	 */
	getPendingMergeStatus(): Promise<import('./types').PendingMergeStatus>;

	/**
	 * Delete `.plastic/bpscm/last-merge.json`. Idempotent. F14 (0.5.2) —
	 * provides an explicit reset path for callers (UI command, MCP tool)
	 * when the persisted record is stale.
	 */
	clearPendingMerge(): Promise<void>;

	/**
	 * Resolve a single file's merge contributors from the persisted record.
	 * Throws when the path doesn't match any tracked conflict or auto-resolved
	 * entry. Caller can fetch contributor content via `getFileContent(revSpec)`.
	 */
	getMergeContributors(path: string): Promise<MergeContributors>;

	/**
	 * F17 (D4, 0.7.0): per-hunk resolution decisions for a single file
	 * from the most recent merge. Returned in source order — `[{lineStart,
	 * lineEnd, source}, …]` where source ∈ 'src' | 'dst' | 'merged' | 'base'
	 * | 'unknown'. Empty array when the path was touched but cm emitted no
	 * recognisable contributor lines (older cm versions, or strategies
	 * that don't produce per-hunk output like keepSource/keepDestination
	 * where the resolution is trivially wholesale-file).
	 *
	 * Throws when no merge record exists or the path isn't tracked.
	 */
	getMergeHunks(path: string): Promise<import('./types').MergeHunk[]>;

	/**
	 * Abort the most recent merge: take a backup, create a subtractive merge
	 * to revert its effect, and clear the pending-merge record. Throws when
	 * no pending merge exists.
	 *
	 * Uses the same backup infrastructure as `cleanStale` so recovery is via
	 * `bpscm_restore_backup`. Destructive — only invoke when the user
	 * explicitly asks to undo a merge.
	 */
	abortMerge(): Promise<AbortMergeResult>;

	/**
	 * D2 / F18 — clear an UNCOMMITTED in-flight merge (workspace state only,
	 * no merge changeset on the branch yet). Counterpart to `abortMerge`
	 * which targets committed merges.
	 *
	 * Detects merge state via `cm status` (`fromMerge=true` markers) AND/OR
	 * the `.plastic/bpscm/last-merge.json` record. Runs
	 * `cm unco . -a --dependencies` (the `--dependencies` flag covers the
	 * moved-file pairs that pass-4 documented as F19 — bare `cm unco -a`
	 * partial-fails on those).
	 *
	 *   - `confirm_bulk: false` (default): preview only. Returns
	 *     `{ previewOnly: true, revertedCount: <est>, samplePaths: [...] }`
	 *     and does not touch the workspace.
	 *   - `confirm_bulk: true`: runs the unco and clears the tracking record.
	 *
	 * Idempotent: returns `cleared: false, note: "no pending merge…"` when
	 * there's nothing to revert.
	 */
	clearUncommittedMerge(opts?: { confirm_bulk?: boolean }): Promise<import('./types').ClearUncommittedMergeResult>;

	// ── Locks ────────────────────────────────────────────────────────

	/** List all lock rules in the organization. */
	listLockRules(): Promise<LockRuleInfo[]>;
	/** Create a new lock rule. */
	createLockRule(rule: LockRuleInfo): Promise<LockRuleInfo>;
	/** Delete all lock rules in the organization. */
	deleteLockRules(): Promise<void>;
	/** Delete lock rules scoped to the current repository. */
	deleteLockRulesForRepo(): Promise<void>;
	/** Release or delete locks on specific items. */
	releaseLocks(itemIds: number[], mode: 'Delete' | 'Release'): Promise<void>;
	/**
	 * List active locks on items in the repository. Used by the VS Code
	 * Release Locks command so users can pick from a multi-select instead of
	 * typing IDs by hand (P5, 0.5.3).
	 *
	 * CLI backend: parses `cm lock list`. May return a subset of `LockInfo`
	 * fields (no `holderBranchName` / `destinationBranchName`).
	 * REST backend: not supported (no GET endpoint in the current spec).
	 * Returns an empty array on parse failure or when cm has no locks to list.
	 */
	listLocks(): Promise<LockInfo[]>;
}

let activeBackend: PlasticBackend | undefined;

/**
 * Get the active backend. Throws if none configured.
 */
export function getBackend(): PlasticBackend {
	if (!activeBackend) {
		throw new Error('No Plastic SCM backend configured');
	}
	return activeBackend;
}

/**
 * Set the active backend instance.
 */
export function setBackend(backend: PlasticBackend): void {
	log(`Backend set to: ${backend.name}`);
	activeBackend = backend;
}

/**
 * Check if any backend is configured.
 */
export function hasBackend(): boolean {
	return !!activeBackend;
}

export { NotSupportedError } from './types';
