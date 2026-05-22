#!/usr/bin/env node
/**
 * BetterPSCM MCP Server — standalone process for AI agent integration.
 *
 * Provides 19 tools, 3 resources, and 2 prompts over stdio transport.
 * Uses the cm CLI backend directly (no vscode dependency).
 *
 * Usage:
 *   node dist/mcp-server.js --workspace /path/to/plastic/workspace
 *
 * Or via VS Code extension when bpscm.mcp.enabled = true.
 */

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { detectCm, isCmAvailable } from '../core/cmCli';
import { CliBackend } from '../core/backendCli';
import { setBackend, getBackend } from '../core/backend';
import type { PlasticBackend } from '../core/backend';
import { listBackups, getBackupManifest, restoreBackup } from '../core/backup';
import { PlasticService } from '../core/service';
import { InMemoryStagingStore } from '../core/stagingStore';
import { BULK_OPERATION_THRESHOLD } from '../core/safety';
import { isFileStale } from '../core/staleDetection';
import { executeDestructiveRevert, AuditLogger } from '../core/destructiveOps';
import { createPlasticContext, PlasticContext } from '../core/context';
import { resolveConfig } from '../util/configResolver';
import { initDetectedConfig } from '../util/config';
import { detectWorkspace, detectCachedToken } from '../util/plasticDetector';
import { getClient, setOrgNameHints, setResolvedOrgName } from '../api/client';
import { createHybridBackend } from '../core/backendHybrid';
import { RestBackend } from '../core/backendRest';
import { buildReviewAudit } from './reviewAudit.js';
import { getReviewSummary, getReviewChains } from './reviewChain.js';
import { normalizePath } from '../util/path';

// ── Standalone logger (stderr, no vscode) ────────────────────────────

// The cm CLI modules import ../util/logger which depends on vscode.
// We monkey-patch the logger module at the module level so the CLI backend
// works without vscode. This is safe because the MCP server is a separate
// process that never loads the vscode module.

// ── Parse CLI args ───────────────────────────────────────────────────

function parseArgs(): { workspace: string } {
	const args = process.argv.slice(2);
	let workspace = process.cwd();
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--workspace' && args[i + 1]) {
			workspace = args[i + 1];
			i++;
		}
	}
	return { workspace };
}

// ── Server setup ─────────────────────────────────────────────────────

const server = new McpServer({
	name: 'betterpscm',
	version: '0.1.0',
});

// ── Helper ───────────────────────────────────────────────────────────

function backend(): PlasticBackend {
	return getBackend();
}

/**
 * MCP-server-local PlasticContext. Built once in main() after the cm binary
 * is detected. Tool handlers read `mcpContext.workspaceRoot` directly instead
 * of reaching for the module-level cm globals — keeps the server's state
 * scoped to this process and consistent with the extension's ctx-driven path.
 */
let mcpContext: PlasticContext | undefined;

/** Get the MCP server's workspace root, with a `.` fallback for the rare
 *  pre-init code path. Replaces the old `getCmWorkspaceRoot() || '.'` idiom. */
function mcpWorkspaceRoot(): string {
	return mcpContext?.workspaceRoot ?? '.';
}

const store = new InMemoryStagingStore();
let service: PlasticService;

function getService(): PlasticService {
	if (!service) {
		service = new PlasticService(backend(), store, mcpWorkspaceRoot(), mcpContext);
	}
	return service;
}

function textResult(text: string) {
	return { content: [{ type: 'text' as const, text }] };
}

function jsonResult(data: unknown) {
	return textResult(JSON.stringify(data, null, 2));
}

function errorResult(msg: string) {
	return { content: [{ type: 'text' as const, text: `Error: ${msg}` }], isError: true as const };
}

// ── Audit logging ────────────────────────────────────────────────────
// All destructive operations are logged to stderr for post-mortem analysis.

function audit(tool: string, action: string, details?: Record<string, unknown>) {
	const entry = {
		timestamp: new Date().toISOString(),
		tool,
		action,
		...details,
	};
	process.stderr.write(`[AUDIT] ${JSON.stringify(entry)}\n`);
}

/**
 * Adapter that routes destructive-ops audit entries through the existing
 * `audit()` stderr JSON sink. Tool names come from the action string
 * (`clean_stale:invoked` → tool='clean_stale', action='invoked').
 */
function makeDestructiveAuditLogger(toolName: string): AuditLogger {
	return {
		log(action, details): void {
			// Strip the `<tool>:` prefix if executeDestructiveRevert included one
			// so the tool column in the audit log stays consistent.
			const colonIdx = action.indexOf(':');
			const bareAction = colonIdx >= 0 ? action.slice(colonIdx + 1) : action;
			audit(`bpscm_${toolName}`, bareAction, details);
		},
	};
}

// ── IPC notifications to extension host ─────────────────────────────
// When the MCP server mutates workspace state (checkin, stage, undo, etc.),
// notify the parent extension process so it can refresh the SCM panel.

function notifyStateChanged(tool: string): void {
	try {
		process.send?.({ type: 'stateChanged', tool });
	} catch {
		// Not running as a forked child process (e.g., standalone stdio mode)
	}
}

// ── Mutex for write operations ──────────────────────────────────────
// Prevents concurrent MCP tool calls from racing on workspace state.

let _mcpLock: Promise<void> = Promise.resolve();

async function withMcpLock<T>(fn: () => Promise<T>): Promise<T> {
	const prev = _mcpLock;
	let releaseFn: () => void;
	_mcpLock = new Promise<void>(resolve => { releaseFn = resolve; });
	await prev;
	try {
		return await fn();
	} finally {
		releaseFn!();
	}
}

// ── Tools ────────────────────────────────────────────────────────────

// 1. bpscm_status — List pending workspace changes
server.registerTool(
	'bpscm_status',
	{
		title: 'Workspace Status',
		description: `List pending changes in the Plastic SCM workspace. Returns file paths, change types, staged status.

Set detect_stale=true to run SHA-256 content comparison and accurately flag CO and CH files that have no real content changes (stale checkouts). Without this flag, CO files are flagged as possiblyStale (may have real changes) — detect_stale=true confirms via content hash.

Set includeRecentMerge=true to augment the result with files touched by the most recent merge that cm omits from status (F6 fix — destination-bias auto-resolved files are otherwise invisible). Augmented entries carry a "mergeOrigin" field set to "mergedClean" (touched but not in cm status) or "mergedAutoResolved" (in cm status AND was a tracked conflict).

levelOfDetail (F21 / D3, 0.7.0): "summary" (default when includeRecentMerge=true) caps the changes array at the first 200 entries and returns counts in 'changesCountByType' / 'totalCount' / '_summary' fields when the augmented set would overflow the tool-output token limit. "full" forces the complete list regardless. When includeRecentMerge=false this parameter is ignored — plain cm status is already small.

TIP: Use detect_stale=true before staging/checkin to avoid commit failures from stale files.`,
		inputSchema: z.object({
			showPrivate: z.boolean().optional().describe('Include unversioned files (default: true)'),
			detect_stale: z.boolean().optional().describe('Run cm diff to accurately detect stale CH files. Adds ~1s but prevents checkin failures. (default: false)'),
			includeRecentMerge: z.boolean().optional().describe('Augment status with files touched by the most recent merge that cm omits (F6 fix). (default: false)'),
			levelOfDetail: z.enum(['summary', 'full']).optional().describe('Response size cap for large merge audits (F21). "summary" (default when includeRecentMerge=true) returns the first 200 entries + counts. "full" returns everything.'),
		}),
	},
	async ({ showPrivate, detect_stale, includeRecentMerge, levelOfDetail }) => {
		try {
			const result = await backend().getStatus(showPrivate ?? true, { includeRecentMerge: includeRecentMerge ?? false });

			// Build set of stale CO+CH files via SHA-256 hash comparison (if requested)
			const stalePaths = new Set<string>();
			if (detect_stale) {
				const wsRoot = mcpWorkspaceRoot();
				const filesToCheck = result.changes
					.filter(c => (c.changeType === 'changed' || c.changeType === 'checkedOut') && c.dataType === 'File')
					.map(c => c.path);
				if (filesToCheck.length > 0) {
					const BATCH_SIZE = 5;
					for (let i = 0; i < filesToCheck.length; i += BATCH_SIZE) {
						const batch = filesToCheck.slice(i, i + BATCH_SIZE);
						const results = await Promise.all(
							batch.map(async (filePath) => ({
								filePath,
								stale: await isFileStale(filePath, wsRoot, mcpContext),
							})),
						);
						for (const { filePath, stale } of results) {
							if (stale) stalePaths.add(filePath);
						}
					}
				}
			}

			const changes = result.changes.map(c => {
				let possiblyStale = false;
				if (detect_stale && (c.changeType === 'checkedOut' || c.changeType === 'changed')) {
					possiblyStale = stalePaths.has(c.path);
				} else if (!detect_stale && c.changeType === 'checkedOut') {
					possiblyStale = true; // without detect_stale, CO is still flagged as "possibly" stale
				}
				return {
					path: c.path,
					type: c.changeType,
					staged: getService().isStaged(c.path),
					possiblyStale,
					...(c.sourcePath ? { sourcePath: c.sourcePath } : {}),
					...(c.mergeOrigin ? { mergeOrigin: c.mergeOrigin } : {}),
				};
			});

			// F21 (D3, 0.7.0): summary-LOD response cap for large merge audits.
			// includeRecentMerge=true regularly produces 200+ entries on real
			// merges; the full response then exceeds the tool-output token
			// limit. Default to 'summary' when includeRecentMerge=true, leave
			// behavior unchanged otherwise. Callers can force the full
			// response with levelOfDetail='full'.
			const branch = await backend().getCurrentBranch();
			const effectiveLod: 'summary' | 'full' =
				levelOfDetail ?? (includeRecentMerge ? 'summary' : 'full');
			const STATUS_LOD_CAP = 200;
			if (effectiveLod === 'summary' && changes.length > STATUS_LOD_CAP) {
				const countsByType: Record<string, number> = {};
				for (const c of changes) countsByType[c.type] = (countsByType[c.type] ?? 0) + 1;
				return jsonResult({
					branch,
					changes: changes.slice(0, STATUS_LOD_CAP),
					totalCount: changes.length,
					changesCountByType: countsByType,
					_summary: `levelOfDetail="summary": showing the first ${STATUS_LOD_CAP} of ${changes.length} entries. Pass levelOfDetail="full" to retrieve them all.`,
				});
			}
			return jsonResult({ branch, changes });
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 2. bpscm_stage — Stage files for checkin
server.registerTool(
	'bpscm_stage',
	{
		title: 'Stage Files',
		description: 'Stage one or more files for the next checkin. Supports exact file paths and directory prefixes (e.g. "Assets/Data" stages all pending files under that directory).',
		inputSchema: z.object({
			paths: z.array(z.string()).describe('File paths or directory prefixes to stage. Directory prefixes match all pending files under that path.'),
		}),
	},
	async ({ paths }) => {
		return withMcpLock(async () => {
			try {
				// Keep directory-prefix resolution in MCP layer (stage handler has this extra UX)
				const status = await backend().getStatus(true);
				const pendingPaths = status.changes.map(c => c.path);
				const resolved: string[] = [];

				for (const p of paths) {
					const normalized = normalizePath(p).replace(/\/$/, '');
					if (pendingPaths.includes(normalized) || pendingPaths.includes(p)) {
						resolved.push(pendingPaths.includes(normalized) ? normalized : p);
						continue;
					}
					const prefix = normalized.endsWith('/') ? normalized : normalized + '/';
					let matchedAny = false;
					for (const pending of pendingPaths) {
						const normalizedPending = normalizePath(pending);
						if (normalizedPending.startsWith(prefix) || normalizedPending.toLowerCase().startsWith(prefix.toLowerCase())) {
							resolved.push(pending);
							matchedAny = true;
						}
					}
					if (!matchedAny) resolved.push(p);
				}

				await getService().stage(resolved, { autoMeta: false });
				notifyStateChanged('bpscm_stage');
				return textResult(`Staged ${resolved.length} file(s). Total staged: ${getService().getStagedPaths().length}`);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		});
	},
);

// 3. bpscm_unstage — Unstage files
server.registerTool(
	'bpscm_unstage',
	{
		title: 'Unstage Files',
		description: 'Remove files from the staging area.',
		inputSchema: z.object({
			paths: z.array(z.string()).describe('File paths to unstage'),
		}),
	},
	async ({ paths }) => {
		return withMcpLock(async () => {
			try {
				await getService().unstage(paths);
				notifyStateChanged('bpscm_unstage');
				return textResult(`Unstaged ${paths.length} file(s). Total staged: ${getService().getStagedPaths().length}`);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		});
	},
);

// 4. bpscm_checkin — Commit staged files
server.registerTool(
	'bpscm_checkin',
	{
		title: 'Check In',
		description: `Check in (commit) staged files with a comment. If no files are staged, checks in all pending changes.

SMART HANDLING:
- auto_add_private=true (default): Automatically runs 'cm add' on any PR (private/untracked) files in the staged set before committing. This eliminates the common friction where new files can't be checked in because they were never added to source control.
- Auto-removes locally-deleted (LD) files via 'cm remove' so deletions commit cleanly.
- Auto-filters stale CO (checked-out but unchanged) files. Set skip_stale_filter=true to bypass this when you have explicitly staged a path set.
- Use exclude_paths to skip specific files.`,
		inputSchema: z.object({
			comment: z.string().describe('Checkin comment'),
			all: z.boolean().optional().describe('Check in all changes, ignoring staging (default: false)'),
			exclude_paths: z.array(z.string()).optional().describe('File paths to exclude from this checkin'),
			auto_add_private: z.boolean().optional().describe('Automatically add private (PR) files to source control before checking in. Essential for new files. (default: true)'),
			skip_stale_filter: z.boolean().optional().describe('Skip the SHA-based stale-checkout pre-filter. Use when an explicit path set should not be pruned. (default: false)'),
		}),
	},
	async ({ comment, all, exclude_paths, auto_add_private, skip_stale_filter }) => {
		return withMcpLock(async () => {
			try {
				audit('bpscm_checkin', 'invoked', { all, excludeCount: exclude_paths?.length ?? 0, auto_add_private, skip_stale_filter });
				const result = await getService().checkin({
					comment,
					all,
					excludePaths: exclude_paths,
					autoAddPrivate: auto_add_private,
					skipStaleFilter: skip_stale_filter,
				});

				audit('bpscm_checkin', 'completed', {
					changesetId: result.changesetId,
					autoAdded: result.autoAdded.length,
					autoRemoved: result.autoRemoved.length,
					autoExcluded: result.autoExcluded.length,
				});
				notifyStateChanged('bpscm_checkin');

				const response: Record<string, unknown> = {
					changesetId: result.changesetId,
					branch: result.branchName,
				};
				if (result.autoAdded.length > 0) {
					response.autoAddedToSourceControl = result.autoAdded;
					response.autoAddNote = `${result.autoAdded.length} private file(s) were automatically added to source control before checkin.`;
				}
				if (result.autoRemoved.length > 0) {
					response.autoRemovedDeleted = result.autoRemoved;
					response.autoRemoveNote = `${result.autoRemoved.length} locally-deleted file(s) were automatically marked for deletion (cm remove) before checkin.`;
				}
				if (result.autoExcluded.length > 0) {
					response.autoExcludedStale = result.autoExcluded;
					response.note = `${result.autoExcluded.length} unchanged item(s) were auto-excluded. Use bpscm_clean_stale to clear stale checkouts.`;
				}
				return jsonResult(response);
			} catch (err) {
				audit('bpscm_checkin', 'error', { error: err instanceof Error ? err.message : String(err) });
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		});
	},
);

// 5. bpscm_diff — Show changeset diff
server.registerTool(
	'bpscm_diff',
	{
		title: 'Changeset Diff',
		description: `List files changed in a specific changeset compared to its parent.

NOTE: Do not shell out to "cm.exe diff <path>" directly — it spawns the configured diff
tool and stalls the session. Use this tool for changeset-vs-changeset diffs, or
bpscm_workcopy_diff for working-copy-vs-base text diffs.`,
		inputSchema: z.object({
			changesetId: z.number().describe('Changeset ID'),
			parentId: z.number().describe('Parent changeset ID'),
		}),
	},
	async ({ changesetId, parentId }) => {
		try {
			const diff = await backend().getChangesetDiff(changesetId, parentId);
			return jsonResult(diff);
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 5b. bpscm_workcopy_diff — Working-copy-vs-{base,mergeSrc,mergeDst} text diff (C5 + F17).
server.registerTool(
	'bpscm_workcopy_diff',
	{
		title: 'Working Copy Diff',
		description: `Return a unified-diff comparing a file's working copy to a comparison side.

Mirrors the shape of "git diff <path>" — the headless-safe replacement for
"cm.exe diff <path>", which spawns Plastic's configured diff tool and stalls
the session (rejected by the C1 in-wrapper guard).

The 'against' param selects what to compare to (default 'base'):
- 'base'      → workcopy vs the workspace's base revision (answers
                 "what did I change locally?"). Pre-0.5.2 behavior.
- 'mergeSrc'  → workcopy vs the src-side contributor of the most recent merge.
                 Pulls the revspec from .plastic/bpscm/last-merge.json; the
                 path must be tracked in conflicts[] or autoResolved[].
                 Use this to answer "which src-side changes did the auto-
                 resolution drop?" (F17).
- 'mergeDst'  → workcopy vs the dst-side contributor of the most recent merge.
                 Use this to answer "what dst-side changes did the merge keep?".

Returns { path, against, unchanged, isBinary, diff, workcopyBytes,
comparisonBytes, comparisonRevSpec? }.
- unchanged=true  → byte-identical to the comparison side; diff is empty
- isBinary=true   → first 8 KB contains a NUL byte; diff text is empty but
                     size counters tell you the file changed
- diff            → unified-diff text suitable for printing or further parsing`,
		inputSchema: z.object({
			path: z.string().describe('Workspace-relative or absolute path to a file in the workspace.'),
			against: z.enum(['base', 'mergeSrc', 'mergeDst']).optional()
				.describe('Comparison side (default: "base"). "mergeSrc"/"mergeDst" require a tracked pending merge containing this path.'),
		}),
	},
	async ({ path, against }) => {
		try {
			const result = await backend().getWorkcopyDiff(path, against);
			return jsonResult(result);
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 6. bpscm_file_diff — Get file content at a revision
server.registerTool(
	'bpscm_file_diff',
	{
		title: 'File Content at Revision',
		description: 'Retrieve file content at a specific revision for diffing.',
		inputSchema: z.object({
			revSpec: z.string().describe('Revision spec (e.g. "revid:123" or "serverpath:/path#cs:42")'),
		}),
	},
	async ({ revSpec }) => {
		try {
			const content = await backend().getFileContent(revSpec);
			if (!content) return errorResult('File not found at revision');
			return textResult(new TextDecoder().decode(content));
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 7. bpscm_branches — List branches
server.registerTool(
	'bpscm_branches',
	{
		title: 'List Branches',
		description: `List branches in the repository.

Optional filters (F8 — keeps the response small on large repos):
  - currentOnly: only the active workspace branch.
  - pattern    : case-insensitive substring match against branch name.
  - owner      : exact match against branch owner (e.g. "alice@org").
  - since      : ISO date (yyyy-MM-dd); only branches modified on/after this date.`,
		inputSchema: z.object({
			currentOnly: z.boolean().optional().describe('Return only the active workspace branch.'),
			pattern: z.string().optional().describe('Case-insensitive substring filter on branch name.'),
			owner: z.string().optional().describe('Exact owner match.'),
			since: z.string().optional().describe('ISO date (yyyy-MM-dd) — branches modified on/after this date.'),
		}),
	},
	async ({ currentOnly, pattern, owner, since }) => {
		try {
			const branches = await backend().listBranches({ currentOnly, pattern, owner, since });
			const current = await backend().getCurrentBranch();
			return jsonResult({ currentBranch: current, branches });
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 7b. bpscm_changesets_on_branch — Range query on changesets for a branch (F12).
server.registerTool(
	'bpscm_changesets_on_branch',
	{
		title: 'Changesets on Branch (Range)',
		description: `List changesets on a specific branch with an optional inclusive [since, until]
range on changeset id. Sorted newest-first.

Use for merge-review audits: "what landed between cs:N (last sync) and HEAD?".
Cheaper than bpscm_list_changesets when you only need recent commits on one branch.`,
		inputSchema: z.object({
			branch: z.string().describe('Full branch spec, e.g. "/main" or "/main/feature/foo".'),
			since: z.number().optional().describe('Inclusive lower bound on changesetid.'),
			until: z.number().optional().describe('Inclusive upper bound on changesetid.'),
			limit: z.number().optional().describe('Maximum entries to return (default: cm decides).'),
		}),
	},
	async ({ branch, since, until, limit }) => {
		try {
			const changesets = await backend().listChangesetsOnBranch(branch, { since, until, limit });
			return jsonResult({ branch, changesets });
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 8. bpscm_create_branch — Create a new branch
server.registerTool(
	'bpscm_create_branch',
	{
		title: 'Create Branch',
		description: 'Create a new branch from the current changeset.',
		inputSchema: z.object({
			name: z.string().describe('Branch name'),
			comment: z.string().optional().describe('Branch comment'),
		}),
	},
	async ({ name, comment }) => {
		try {
			const branch = await backend().createBranch(name, comment);
			return jsonResult(branch);
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 9. bpscm_switch_branch — Switch to a branch
server.registerTool(
	'bpscm_switch_branch',
	{
		title: 'Switch Branch',
		description: 'Switch the workspace to a different branch.',
		inputSchema: z.object({
			branchName: z.string().describe('Full branch name (e.g. /main/feature)'),
		}),
	},
	async ({ branchName }) => {
		return withMcpLock(async () => {
			try {
				await backend().switchBranch(branchName);
				return textResult(`Switched to branch "${branchName}"`);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		});
	},
);

// 10. bpscm_file_history — Show file revision history
server.registerTool(
	'bpscm_file_history',
	{
		title: 'File History',
		description: 'Show the revision history for a specific file.',
		inputSchema: z.object({
			path: z.string().describe('File path'),
		}),
	},
	async ({ path }) => {
		try {
			const history = await backend().getFileHistory(path);
			return jsonResult(history);
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 11. bpscm_annotate — Blame/annotate a file
server.registerTool(
	'bpscm_annotate',
	{
		title: 'Annotate (Blame)',
		description: 'Show line-by-line blame information for a file.',
		inputSchema: z.object({
			path: z.string().describe('File path'),
		}),
	},
	async ({ path }) => {
		try {
			const blame = await backend().getBlame(path);
			const lines = blame.map(l =>
				`${String(l.lineNumber).padStart(4)} | cs:${String(l.changesetId).padStart(5)} | ${l.author.padEnd(20)} | ${l.content}`,
			);
			return textResult(lines.join('\n'));
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 12. bpscm_merge — Merge branches
server.registerTool(
	'bpscm_merge',
	{
		title: 'Merge Branches',
		description: `Merge a source branch into a target branch.

Response shapes:
  preview=true  → MergeReport: { canMerge, conflicts[], sourceOnlyChanges[], directoryOps[], changesetsToMerge, message? }
  preview=false → MergeResult: { changesetId, conflicts[], autoResolved[], mergedPaths[] }

Each entry in conflicts[] / autoResolved[] is structured:
  { path, conflictIndex, srcRevSpec, dstRevSpec, baseRevSpec?, resolution, discardedSideHasDelta? }
where resolution ∈ 'source' | 'destination' | 'threeWay' | 'manual' | 'unresolved'.

discardedSideHasDelta (F24, 0.7.0): true on autoResolved entries when the
strategy was keepSource/keepDestination — those are WHOLESALE-FILE takes,
not hunk-level merges, so the discarded side's edits are gone. Pair with
the top-level discardedSideWarning, which lists the count + the
bpscm_workcopy_diff against=mergeDst/mergeSrc command to inspect each
file's dropped side.

mergedPaths lists EVERY file the merge engine touched — including auto-resolved files
that 'cm status' does not surface post-merge. Use this list for pre-commit review.

workspaceState (D1 / F23 — 0.7.0): when the merge commits a new changeset on the
branch the workspace is currently on, the wrapper follows up with cm update to
advance the workspace's configured changeset. Possible values:
  'advanced'            — workspace base advanced to the new changesetId. Next checkin
                          will succeed normally.
  'hybrid-needs-update' — merge committed but cm update couldn't advance the base.
                          The next checkin will throw MERGE_NEEDED. workspaceStateWarning
                          carries the recovery hint (Plastic GUI "Update Workspace" or
                          'cm update . --changeset=<csId>' from a shell). F23 root cause.
  'not-applicable'      — workspace is on a different branch; the wrapper does not
                          touch its base.
  'unknown'             — couldn't determine the post-update state (rare).

mergeStrategy (default 'threeWayAuto'):
  'threeWayAuto'      — preview-first. If preview shows any conflict, returns the
                        conflict list WITHOUT executing (changesetId=0). Only executes
                        when preview is conflict-free. This avoids cm's externally-
                        registered mergetool spawning on unresolvable conflicts.
  'keepSource'        — --keepsource. Source side taken wholesale on every text
                        conflict. Executes unconditionally; no mergetool spawn.
  'keepDestination'   — --keepdestination. Destination side taken wholesale.
                        Executes unconditionally; no mergetool spawn.
  'manual'            — same preview-first behavior as threeWayAuto. Will gain
                        distinct semantics once the conflict-resolution tools land in C3.

Notes:
  - This tool replaces the v0.4.x merge path that silently dropped auto-resolved conflicts
    (F2) and returned cm's help banner as conflicts on bad arg shapes (F1). All merges now
    go through a machine-readable parser that surfaces every FILE_CONFLICT regardless of cm
    exit code. See docs/plans/2026-05-21-mcp-merge-fixes.md.
  - Headless-safety flags (--machinereadable, --fieldseparator, --endlineseparator) are
    auto-injected by the in-wrapper guard; callers do not need to pass them.
  - Do NOT shell out to "cm.exe merge" directly from Bash — it spawns Plastic's configured
    mergetool on unresolvable conflicts and stalls the session. The C1 Bash hook blocks
    these calls; this MCP tool is the headless-safe entry point.
  - protectedPaths (F13): glob patterns that the caller wants to defend against accidental
    deletion. Before the merge executes, the wrapper runs a preview and checks any deletion
    entries (APPLY|DEL lines) against the patterns. The protectedPathsAction switch decides
    whether a hit warns (default) or aborts. DA-style use case: pass ["docs/**"] to be
    notified if a merge would re-de-track the project's documentation tree.
  - levelOfDetail (F16, preview only): "summary" (default) returns counts + the conflict
    list, dropping the full sourceOnlyChanges and directoryOps arrays — keeps the response
    small (~few KB) even for 300+ path merges. "full" returns the complete MergeReport
    including every changed/added/deleted source-only entry. Use "full" when you need to
    audit every path the merge will touch.`,
		inputSchema: z.object({
			sourceBranch: z.string().describe('Source branch name'),
			targetBranch: z.string().describe('Target branch name'),
			comment: z.string().optional().describe('Merge comment'),
			preview: z.boolean().optional().describe('Only preview, do not execute (default: false)'),
			mergeStrategy: z.enum(['threeWayAuto', 'keepSource', 'keepDestination', 'manual']).optional()
				.describe('Auto-resolution policy (default: threeWayAuto). Ignored when preview=true.'),
			protectedPaths: z.array(z.string()).optional()
				.describe('Glob patterns. If the merge would delete a matching path, warn or abort per protectedPathsAction.'),
			protectedPathsAction: z.enum(['warn', 'abort']).optional()
				.describe('Behavior when a protectedPaths glob hits a deletion: "warn" (default) attaches a violation list to the response; "abort" refuses to execute and returns the violation list with changesetId=0.'),
			levelOfDetail: z.enum(['summary', 'full']).optional()
				.describe('Preview response size — "summary" (default) drops sourceOnlyChanges/directoryOps arrays, keeps counts + conflicts; "full" returns everything. Ignored when preview=false.'),
		}),
	},
	async ({ sourceBranch, targetBranch, comment, preview, mergeStrategy, protectedPaths, protectedPathsAction, levelOfDetail }) => {
		return withMcpLock(async () => {
			try {
				if (preview) {
					const report = await backend().checkMergeAllowed(sourceBranch, targetBranch);
					// F16: default to a summary shape so 300-path merge previews
					// don't blow past the tool-output cap. Caller opts into the
					// full report by passing levelOfDetail='full'.
					const detail = levelOfDetail ?? 'summary';
					if (detail === 'summary') {
						return jsonResult({
							canMerge: report.canMerge,
							conflicts: report.conflicts,
							conflictCount: report.conflicts.length,
							sourceOnlyCount: report.sourceOnlyChanges.length,
							directoryOpsCount: report.directoryOps.length,
							changesetsToMerge: report.changesetsToMerge,
							...(report.message ? { message: report.message } : {}),
							_summary: 'sourceOnlyChanges and directoryOps arrays omitted — pass levelOfDetail="full" to see them.',
						});
					}
					return jsonResult(report);
				}

				// 0.5.2: F7 (Unity reimport warning) and F13 (protectedPaths)
				// are now done inside backend.executeMerge so VS Code commands
				// and MCP callers both get the same behavior. We just forward
				// the options through and surface the result verbatim.
				const result = await backend().executeMerge(
					sourceBranch, targetBranch, comment, mergeStrategy,
					{ protectedPaths, protectedPathsAction },
				);
				return jsonResult(result);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		});
	},
);


// 12a–c. C3 — Conflict surface (F6 + F9)

// bpscm_list_pending_merges — Read the most recent persisted merge record.
server.registerTool(
	'bpscm_list_pending_merges',
	{
		title: 'List Pending Merges',
		description: `Return the most recent merge record persisted by bpscm_merge.

After every successful executeMerge call, the wrapper writes a record to
.plastic/bpscm/last-merge.json with the source/target branches, strategy,
resulting changeset, conflict list, auto-resolved list, and full mergedPaths.
This tool reads that record so callers can audit what the last merge did —
especially useful given F6, where 'cm status' silently hides files that
destination-bias auto-resolution touched.

Returns:
  - { record: <PendingMergeRecord> }     normal case
  - { record: null }                     no merge tracked, workspace clean
  - { record: null, untrackedMergeFiles: [...] }
                                          F14: workspace has merge-touched
                                          files (cm status reports "Merge from N"
                                          on them) but no record exists. This
                                          happens after a pre-0.5.0 merge OR
                                          after the file was manually deleted.
                                          Use bpscm_clear_pending_merge to
                                          drop the record explicitly, or
                                          accept that the wrapper can't tell
                                          you which contributors landed where.`,
		inputSchema: z.object({}),
	},
	async () => {
		try {
			// 0.5.2: delegate to backend so the VS Code extension gets the same
			// "workspace has merge state but no record" detection (F14).
			const status = await backend().getPendingMergeStatus();
			if (status.record) return jsonResult({ record: status.record });
			if (status.untrackedMergeFiles && status.untrackedMergeFiles.length > 0) {
				return jsonResult({ record: null, untrackedMergeFiles: status.untrackedMergeFiles });
			}
			return jsonResult({ record: null });
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// bpscm_clear_uncommitted_merge — Wipe an uncommitted in-flight merge (F18 / D2).
server.registerTool(
	'bpscm_clear_uncommitted_merge',
	{
		title: 'Clear Uncommitted Merge',
		description: `Revert an UNCOMMITTED in-flight merge by running 'cm unco . -a --dependencies'.
Covers the F18 gap that bpscm_abort_merge does not — abortMerge targets
committed merges (via subtractive-merge changeset) and throws "No pending
merge to abort" when there's no record. This tool handles the workspace-state
case: pre-0.5.0 orphan merges, externally-driven merges, or any state where
'cm status' reports fromMerge=true paths without a tracking record.

Detection: union of '.plastic/bpscm/last-merge.json' AND cm-reported
fromMerge paths. Either signal alone is enough; both clean → no-op.

Revert is wholesale: 'cm unco . -a --dependencies' reverts EVERY pending
change in the workspace, not just merge-touched ones. The --dependencies
flag is essential — bare 'cm unco -a' partial-fails on moved-file pairs
(F19 from pass 4).

Schema:
  - confirm_bulk: false (default) — preview only. Returns the candidate
    count + first ~10 paths, does NOT touch the workspace.
  - confirm_bulk: true — runs cm unco and clears the tracking record.

Response:
  { cleared, previewOnly, revertedCount, samplePaths, hadRecord, hadUntrackedMergeFiles, note }

Idempotent: when there's nothing to clear, returns cleared=false with a
clean note. Safe to call defensively.`,
		inputSchema: z.object({
			confirm_bulk: z.boolean().optional().describe('Set to true to actually run cm unco. Default false (preview only).'),
		}),
	},
	async ({ confirm_bulk }) => {
		return withMcpLock(async () => {
			try {
				const result = await backend().clearUncommittedMerge({ confirm_bulk });
				if (result.cleared) {
					notifyStateChanged('bpscm_clear_uncommitted_merge');
				}
				return jsonResult(result);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		});
	},
);

// bpscm_clear_pending_merge — Explicit reset of the persisted merge record.
server.registerTool(
	'bpscm_clear_pending_merge',
	{
		title: 'Clear Pending Merge Record',
		description: `Delete .plastic/bpscm/last-merge.json. Idempotent — no error
when the file is already absent.

Use when the persisted record is stale (workspace has moved past the merge but
the wrapper still has the old record) OR after manual cleanup so subsequent
bpscm_list_pending_merges calls return cleanly. Does NOT touch the workspace
files themselves — that's bpscm_abort_merge's job.`,
		inputSchema: z.object({}),
	},
	async () => {
		try {
			await backend().clearPendingMerge();
			return jsonResult({ cleared: true });
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// bpscm_get_merge_hunks — D4 / F17: per-hunk resolution decisions for one file.
server.registerTool(
	'bpscm_get_merge_hunks',
	{
		title: 'Get Merge Hunks',
		description: `Return per-hunk resolution decisions for ONE file from the most recent
merge. Captured during executeMerge via 'cm merge --printcontributors' and
persisted into .plastic/bpscm/last-merge.json.

Each hunk:
  { lineStart, lineEnd, source }
where source ∈
  'src'     — took source-branch lines wholesale
  'dst'     — kept destination-branch lines
  'merged'  — Plastic's 3-way text engine produced new content
  'base'    — both sides removed the lines; kept ancestor (rare)
  'unknown' — cm reported a marker we didn't recognise (rawSource populated)

Returns an empty array when the path was touched but no per-hunk data
exists — that happens for keepSource/keepDestination strategies (wholesale-
file takes, not hunk-level), or older cm versions that don't emit
contributor lines. Throws when no merge record exists or the path isn't
tracked. Pair with bpscm_get_merge_contributors for the file-level
revspecs and bpscm_workcopy_diff(path, against: 'mergeSrc' | 'mergeDst')
for byte-level inspection.`,
		inputSchema: z.object({
			path: z.string().describe('Path of the merge-touched file. Server-relative or workspace-relative; matched with case-insensitive suffix logic.'),
		}),
	},
	async ({ path }) => {
		try {
			const hunks = await backend().getMergeHunks(path);
			return jsonResult({ path, hunks });
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// bpscm_get_merge_contributors — Structured contributor info for a single conflict.
server.registerTool(
	'bpscm_get_merge_contributors',
	{
		title: 'Get Merge Contributors',
		description: `Return structured src / dst / base contributor info for one file in
the most recent merge. Pull the actual file content via bpscm_diff (with
the returned revspecs) when you need to compare bytes.

Throws when the path is not tracked in the pending merge record.`,
		inputSchema: z.object({
			path: z.string().describe('Path of the merge-touched file. Server-relative or workspace-relative; matched with case-insensitive suffix logic.'),
		}),
	},
	async ({ path }) => {
		try {
			const contributors = await backend().getMergeContributors(path);
			return jsonResult(contributors);
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// bpscm_abort_merge — Revert the most recent merge via subtractive merge.
server.registerTool(
	'bpscm_abort_merge',
	{
		title: 'Abort Merge',
		description: `Revert the most recent merge.

Creates a subtractive-merge changeset that undoes the effect of the merge
changeset on the destination branch. The original merge changeset stays in
history; the revert is non-destructive. The pending-merge record is cleared
after the revert completes.

Use when: a merge produced unexpected results and you want to roll it back
without rewriting history. Pair with bpscm_list_pending_merges first to
confirm the right merge will be reverted.`,
		inputSchema: z.object({}),
	},
	async () => {
		return withMcpLock(async () => {
			try {
				const result = await backend().abortMerge();
				notifyStateChanged('bpscm_abort_merge');
				return jsonResult(result);
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		});
	},
);

// 13. bpscm_create_review — Create a code review
server.registerTool(
	'bpscm_create_review',
	{
		title: 'Create Code Review',
		description: 'Create a code review for a branch, changeset, or label.',
		inputSchema: z.object({
			title: z.string().describe('Review title'),
			targetType: z.enum(['Branch', 'Changeset', 'Label']).describe('What to review'),
			targetId: z.number().describe('ID of the target (branch/changeset/label)'),
			description: z.string().optional(),
			reviewers: z.array(z.string()).optional().describe('Reviewer usernames'),
		}),
	},
	async ({ title, targetType, targetId, description, reviewers }) => {
		try {
			const review = await backend().createCodeReview({
				title, targetType, targetId, description, reviewers,
			});
			return jsonResult(review);
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 14. bpscm_list_reviews — List code reviews
server.registerTool(
	'bpscm_list_reviews',
	{
		title: 'List Code Reviews',
		description: 'List code reviews with optional filter.',
		inputSchema: z.object({
			filter: z.enum(['all', 'assignedToMe', 'createdByMe', 'pending']).optional()
				.describe('Filter reviews (default: all)'),
		}),
	},
	async ({ filter }) => {
		try {
			const reviews = await backend().listCodeReviews(filter ?? 'all');
			return jsonResult(reviews);
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 15. bpscm_get_review_audit — Full review audit with resolved comments
server.registerTool(
	'bpscm_get_review_audit',
	{
		title: 'Get Code Review Audit',
		description: `Get a code review's full audit log: review metadata plus all comments with resolved file paths and line numbers, grouped by file.

Provide either reviewId (direct lookup) or branch (finds first review targeting that branch). Requires hybrid backend (auto-detected from Plastic desktop client SSO token).

NOTE: This tool dumps the full text of every comment and can swamp small context budgets. For token-efficient access prefer bpscm_get_review_summary (compact handles + previews) followed by bpscm_get_review_chain to pull only the chains you care about.`,
		inputSchema: z.object({
			reviewId: z.number().optional().describe('Review ID for direct lookup'),
			branch: z.string().optional().describe('Branch name — finds the first review targeting this branch'),
		}),
	},
	async ({ reviewId, branch }) => {
		try {
			const result = await buildReviewAudit({ reviewId, branch });
			return jsonResult(result);
		} catch (err) {
			if (err instanceof Error && err.name === 'NotSupportedError') {
				return errorResult('Review comments require REST API. Sign in to the Plastic desktop client so the SSO token can be auto-detected.');
			}
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 15a. bpscm_get_review_summary — Compact review summary with chain handles
server.registerTool(
	'bpscm_get_review_summary',
	{
		title: 'Get Code Review Summary',
		description: `Compact, token-efficient view of a code review.

Returns review metadata plus one short summary per comment chain:
  - handle: opaque id used to pull the full chain via bpscm_get_review_chain
  - anchor: { filePath, line } for anchored chains (omitted for general chains)
  - type: Plastic comment type (Comment / Question / Change / …)
  - preview: ~120-char snippet of the root comment

A "chain" is a reply tree (root + descendants linked by parentCommentId).
Use this to discover what's in a review without loading every comment, then
call bpscm_get_review_chain with the handles you actually need.

Provide either reviewId or branch.`,
		inputSchema: z.object({
			reviewId: z.number().optional().describe('Review ID for direct lookup'),
			branch: z.string().optional().describe('Branch name — finds the first review targeting this branch'),
		}),
	},
	async ({ reviewId, branch }) => {
		try {
			const result = await getReviewSummary({ reviewId, branch });
			return jsonResult(result);
		} catch (err) {
			if (err instanceof Error && err.name === 'NotSupportedError') {
				return errorResult('Review comments require REST API. Sign in to the Plastic desktop client so the SSO token can be auto-detected.');
			}
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 15b. bpscm_get_review_chain — Pull full text of specific chains by handle
server.registerTool(
	'bpscm_get_review_chain',
	{
		title: 'Get Code Review Chain',
		description: `Fetch the full comment text for one or more chains in a code review.

Get handles from bpscm_get_review_summary first, then pass them here as an
array. Each returned chain contains the root comment plus all descendant
replies in pre-order (root → reply → reply-of-reply, …) so the conversation
reads top-to-bottom.

Handles that don't match any chain in the current review are returned in
missingHandles instead of erroring.

Provide either reviewId or branch.`,
		inputSchema: z.object({
			reviewId: z.number().optional().describe('Review ID for direct lookup'),
			branch: z.string().optional().describe('Branch name — finds the first review targeting this branch'),
			handles: z.array(z.string()).describe('Chain handles obtained from bpscm_get_review_summary'),
		}),
	},
	async ({ reviewId, branch, handles }) => {
		try {
			const result = await getReviewChains({ reviewId, branch, handles });
			return jsonResult(result);
		} catch (err) {
			if (err instanceof Error && err.name === 'NotSupportedError') {
				return errorResult('Review comments require REST API. Sign in to the Plastic desktop client so the SSO token can be auto-detected.');
			}
			return errorResult(err instanceof Error ? err.message : String(err));
		}
	},
);

// 16. bpscm_add — Add private files to source control
server.registerTool(
	'bpscm_add',
	{
		title: 'Add Files to Source Control',
		description: `Add private (untracked) files to Plastic SCM source control. Private files (PR) exist on disk but are not tracked — they CANNOT be checked in until added.

This is the missing step when new files are created: they start as PR, must be added (→ AD), then checked in.

Supports exact file paths and directory prefixes (e.g. "Assets/Scripts/AbilityChain" adds all private files under that directory). Also supports auto_add_meta=true to automatically include companion .meta files.`,
		inputSchema: z.object({
			paths: z.array(z.string()).describe('File paths or directory prefixes to add. Directory prefixes match all private files under that path.'),
			auto_add_meta: z.boolean().optional().describe('Automatically include .meta companion files for any matched file. Essential for Unity projects. (default: true)'),
		}),
	},
	async ({ paths, auto_add_meta }) => {
		return withMcpLock(async () => {
			try {
				audit('bpscm_add', 'invoked', { pathCount: paths.length, auto_add_meta });
				const added = await getService().addToSourceControl(paths, { autoMeta: auto_add_meta !== false });
				if (added.length === 0) {
					return errorResult(
						'No private (PR) files matched the given paths. ' +
						'Files must be PR (untracked) to be added. Use bpscm_status to see current file states.',
					);
				}
				audit('bpscm_add', 'completed', { addedCount: added.length });
				notifyStateChanged('bpscm_add');
				return jsonResult({
					addedFiles: added.length,
					paths: added,
					message: `Added ${added.length} file(s) to source control. They are now AD (added) and can be checked in.`,
				});
			} catch (err) {
				audit('bpscm_add', 'error', { error: err instanceof Error ? err.message : String(err) });
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		});
	},
);

// 17. bpscm_undo_checkout — Revert checkouts on specific files
server.registerTool(
	'bpscm_undo_checkout',
	{
		title: 'Undo Checkout',
		description: `Revert (undo) the checkout on specific files, restoring them to their last checked-in version.

IMPORTANT — WHAT THIS ACTUALLY DOES:
- On CO (checked-out) files: Reverts to last checked-in version. Local edits are DISCARDED.
- On AD (added) files: DELETES the file from source control AND from disk. This is DESTRUCTIVE — the file will be gone.
- On CH (changed) files: Reverts to last checked-in version. Local edits are DISCARDED.

SAFETY GUARDS:
- NEVER operates on AD (added) or PR (private) files. For AD files, 'undo checkout' means DELETE — use bpscm_discard_add instead if you truly want that.
- Blocks bulk operations on more than ${BULK_OPERATION_THRESHOLD} files.
- Reports exactly which files will lose local modifications BEFORE executing.
- All operations are audit-logged.

To simply un-stage files without discarding changes, use bpscm_unstage.`,
		inputSchema: z.object({
			paths: z.array(z.string()).describe('File paths to undo checkout on (CO files only)'),
			confirm_bulk: z.boolean().optional().describe(`Required when reverting more than ${BULK_OPERATION_THRESHOLD} files. (default: false)`),
		}),
	},
	async ({ paths, confirm_bulk }) => {
		return withMcpLock(async () => {
			try {
				audit('bpscm_undo_checkout', 'invoked', { pathCount: paths.length, confirm_bulk });

				// Guard 1: Bulk operation threshold
				if (paths.length > BULK_OPERATION_THRESHOLD && !confirm_bulk) {
				audit('bpscm_undo_checkout', 'blocked_bulk', { pathCount: paths.length });
				return errorResult(
					`Refusing to undo checkout on ${paths.length} files (threshold: ${BULK_OPERATION_THRESHOLD}). ` +
					`This is a safety guard against accidental mass reverts. ` +
					`Set confirm_bulk=true to proceed.\n\n` +
					`First 10 files:\n` +
					paths.slice(0, 10).map(p => `  - ${p}`).join('\n') +
					(paths.length > 10 ? `\n  ... and ${paths.length - 10} more` : ''),
				);
			}

			// Classify files by change type
			const status = await backend().getStatus(true);
			const changeMap = new Map(status.changes.map(c => [c.path, c.changeType]));

			const safePaths: string[] = [];  // CO, CH — safe to undo (reverts to last version)
			const destructivePaths: string[] = [];  // AD — undo = DELETE from source control
			const privatePaths: string[] = [];  // PR — not tracked, nothing to undo
			const unknownPaths: string[] = [];  // Not in status at all

			for (const p of paths) {
				const changeType = changeMap.get(p) || changeMap.get(normalizePath(p));
				if (changeType === 'added') {
					destructivePaths.push(p);
				} else if (changeType === 'private') {
					privatePaths.push(p);
				} else if (changeType === 'checkedOut' || changeType === 'changed') {
					safePaths.push(p);
				} else if (!changeType) {
					unknownPaths.push(p);
				} else {
					safePaths.push(p);
				}
			}

			// Hard block on destructive paths — NEVER silently delete AD files
			if (destructivePaths.length > 0) {
				audit('bpscm_undo_checkout', 'blocked_destructive', {
					destructiveCount: destructivePaths.length,
					safeCount: safePaths.length,
				});
				const msg = [
					`BLOCKED: ${destructivePaths.length} file(s) are newly-added (AD).`,
					`Undoing checkout on AD files DELETES them from source control AND disk.`,
					`This would permanently destroy these files and break all Unity references.`,
					``,
					`AD files that would be deleted:`,
					...destructivePaths.slice(0, 20).map(p => `  - ${p}`),
					destructivePaths.length > 20 ? `  ... and ${destructivePaths.length - 20} more` : '',
					``,
					`What you probably want instead:`,
					`  - To check in these files: use bpscm_add then bpscm_checkin`,
					`  - To un-stage without losing changes: use bpscm_unstage`,
				];
				if (safePaths.length > 0) {
					msg.push(
						``,
						`${safePaths.length} CO/CH file(s) CAN be safely reverted. Call again with only those paths.`,
					);
				}
				return errorResult(msg.join('\n'));
			}

			// Block private paths — nothing to undo
			if (privatePaths.length > 0 && safePaths.length === 0) {
				return errorResult(
					`All ${privatePaths.length} file(s) are private (PR/untracked). ` +
					`There is nothing to undo — these files were never checked out. ` +
					`Use bpscm_add to add them to source control, or bpscm_checkin with auto_add_private=true.`,
				);
			}

			// Execute via the shared destructive-ops layer (backup + audit + Unity
			// classification). Bulk guard is disabled here because the tool accepts
			// explicit per-file paths — callers that pass too many paths intend it.
			const wsRoot = mcpWorkspaceRoot();
			const wsName = (await backend().getCurrentBranch()) || 'unknown-workspace';
			const changeTypeByPath = new Map<string, string>();
			for (const p of safePaths) {
				changeTypeByPath.set(p, changeMap.get(p) || changeMap.get(normalizePath(p)) || 'unknown');
			}

			const revertResult = await executeDestructiveRevert({
				tool: 'undo_checkout',
				files: safePaths,
				backend: backend(),
				workspaceRoot: wsRoot,
				workspaceName: wsName,
				changeTypeByPath,
				backupBaseDir: process.env.PLASTIC_BACKUP_DIR,
				audit: makeDestructiveAuditLogger('undo_checkout'),
			});

			const reverted = revertResult.reverted;
			const backupPath = revertResult.backupPath;
			const criticalFiles = revertResult.classification.criticalFiles;
			store.remove(reverted);
			notifyStateChanged('bpscm_undo_checkout');

			const result: Record<string, unknown> = {
				revertedFiles: reverted.length,
				paths: reverted,
				message: `Reverted ${reverted.length} file(s) to their last checked-in version. Local modifications have been discarded.`,
			};
			if (criticalFiles.length > 0) {
				result.criticalFilesReverted = criticalFiles;
				result.unityWarning = `${criticalFiles.length} Unity-critical file(s) (.meta/.unity/.prefab/.asset/.asmdef) were reverted. Verify scene/prefab references after reopening Unity.`;
			}
			if (privatePaths.length > 0) {
				result.skippedPrivate = privatePaths;
				result.privateNote = `${privatePaths.length} private file(s) were skipped — nothing to undo on untracked files.`;
			}
			if (unknownPaths.length > 0) {
				result.unknownPaths = unknownPaths;
			}
			if (backupPath) {
				result.backupPath = backupPath;
				result.backupNote = `Working copies backed up to ${backupPath}. To recover, call the bpscm_restore_backup MCP tool (if it isn't already loaded, request it via ToolSearch select:mcp__plastic-scm__bpscm_restore_backup).`;
			}
			return jsonResult(result);
		} catch (err) {
			audit('bpscm_undo_checkout', 'error', { error: err instanceof Error ? err.message : String(err) });
			return errorResult(err instanceof Error ? err.message : String(err));
		}
		});
	},
);

// 18. bpscm_clean_stale — Auto-detect and undo stale checkouts
server.registerTool(
	'bpscm_clean_stale',
	{
		title: 'Clean Stale Checkouts',
		description: `Automatically detect and undo stale checkouts — files checked out but with no real content changes.

Detects TWO kinds of stale files via SHA-256 content comparison:
- CO (checkedOut) files where working copy is byte-identical to base revision
- CH (changed) files where working copy is byte-identical to base revision (stale checkout that cm reports as "changed")

SAFETY:
- Never touches added (AD), private (PR), deleted (DE), or moved (MV) files.
- CH files are only reverted if content comparison confirms they are unchanged.
- Defaults to dry_run=true (preview mode). You must explicitly set dry_run=false to execute.
- Blocks bulk reverts of more than ${BULK_OPERATION_THRESHOLD} files unless confirmed.
- All operations are audit-logged.

Run this before checkin to avoid commit failures from unchanged files.`,
		inputSchema: z.object({
			dry_run: z.boolean().optional().describe('Preview stale files without reverting. DEFAULTS TO TRUE (safe). Set to false to actually revert.'),
			confirm_bulk: z.boolean().optional().describe(`Required when reverting more than ${BULK_OPERATION_THRESHOLD} files. (default: false)`),
		}),
	},
	async ({ dry_run, confirm_bulk }) => {
		return withMcpLock(async () => {
			try {
				// Default to dry_run=true for safety
				const isDryRun = dry_run !== false;

			audit('bpscm_clean_stale', 'invoked', { dry_run: isDryRun, confirm_bulk });

			const status = await backend().getStatus(false);

			const wsRoot = mcpWorkspaceRoot();

			// Phase 1: CO files — content-compare because CO only means "checked out",
			// NOT "unchanged". Unity checks out scenes/assets on open; real edits exist
			// while Plastic still reports CO (filesystem watcher promotion to CH is delayed).
			const coFileCandidates = status.changes
				.filter(c => c.changeType === 'checkedOut' && c.dataType === 'File')
				.map(c => c.path);

			const staleCO: string[] = [];
			if (coFileCandidates.length > 0) {
				audit('bpscm_clean_stale', 'checking_co_files', { count: coFileCandidates.length });
				const BATCH_SIZE = 5;
				for (let i = 0; i < coFileCandidates.length; i += BATCH_SIZE) {
					const batch = coFileCandidates.slice(i, i + BATCH_SIZE);
					const results = await Promise.all(
						batch.map(async (filePath) => ({
							filePath,
							stale: await isFileStale(filePath, wsRoot, mcpContext),
						})),
					);
					for (const { filePath, stale } of results) {
						if (stale) {
							staleCO.push(filePath);
						}
					}
				}
				audit('bpscm_clean_stale', 'co_analysis', {
					totalCO: coFileCandidates.length,
					staleCO: staleCO.length,
					trulyChangedCO: coFileCandidates.length - staleCO.length,
				});
			}

			// Phase 2: CH files may be stale if content matches base revision.
			// This happens when an agent checks out a file, makes a no-op edit (or
			// edits then reverts), and cm status still reports CH based on metadata.
			const chFiles = status.changes
				.filter(c => c.changeType === 'changed' && c.dataType === 'File')
				.map(c => c.path);

			const staleCH: string[] = [];
			const trulyChangedCount = { value: 0 };

			if (chFiles.length > 0) {
				audit('bpscm_clean_stale', 'checking_ch_files', { count: chFiles.length });
				const BATCH_SIZE = 5;
				for (let i = 0; i < chFiles.length; i += BATCH_SIZE) {
					const batch = chFiles.slice(i, i + BATCH_SIZE);
					const results = await Promise.all(
						batch.map(async (filePath) => ({
							filePath,
							stale: await isFileStale(filePath, wsRoot, mcpContext),
						})),
					);
					for (const { filePath, stale } of results) {
						if (stale) {
							staleCH.push(filePath);
						} else {
							trulyChangedCount.value++;
						}
					}
				}
				audit('bpscm_clean_stale', 'ch_analysis', {
					totalCH: chFiles.length,
					staleCH: staleCH.length,
					trulyChanged: trulyChangedCount.value,
				});
			}

			const staleFiles = [...staleCO, ...staleCH];

			// Report what we're NOT touching for transparency
			const addedFiles = status.changes.filter(c => c.changeType === 'added').length;
			const changedFiles = trulyChangedCount.value;

			if (staleFiles.length === 0) {
				audit('bpscm_clean_stale', 'no_stale_found');
				return textResult(
					`No stale checkouts detected. ` +
					`Workspace has ${addedFiles} added and ${changedFiles} truly changed file(s) — these are left untouched.` +
					(chFiles.length > 0 ? ` (${chFiles.length} CH files were content-compared and all have real changes.)` : ''),
				);
			}

			if (isDryRun) {
				audit('bpscm_clean_stale', 'dry_run', { staleCount: staleFiles.length, staleCOCount: staleCO.length, staleCHCount: staleCH.length });
				return jsonResult({
					staleFiles,
					count: staleFiles.length,
					breakdown: {
						staleCO: staleCO.length,
						staleCOPaths: staleCO,
						staleCH: staleCH.length,
						staleCHPaths: staleCH,
						skippedCO: coFileCandidates.length - staleCO.length,
					},
					skipped: { added: addedFiles, trulyChanged: changedFiles },
					message: `DRY RUN (default) — ${staleCO.length} stale CO + ${staleCH.length} stale CH file(s) would be reverted. ` +
						`${coFileCandidates.length - staleCO.length} CO file(s) with real changes preserved. ` +
						`Set dry_run=false to execute.`,
				});
			}

			// Execute via the shared destructive-ops layer — handles bulk guard,
			// backup, audit, Unity-critical detection. The MCP tool passes
			// enforceBulkGuard=!confirm_bulk so a missing confirmation blocks
			// the operation. See src/core/destructiveOps.ts.
			const wsName = (await backend().getCurrentBranch()) || 'unknown-workspace';
			const changeTypeByPath = new Map<string, string>();
			for (const p of staleCO) changeTypeByPath.set(p, 'checkedOut');
			for (const p of staleCH) changeTypeByPath.set(p, 'changed');

			const revertResult = await executeDestructiveRevert({
				tool: 'clean_stale',
				files: staleFiles,
				backend: backend(),
				workspaceRoot: wsRoot,
				workspaceName: wsName,
				changeTypeByPath,
				enforceBulkGuard: !confirm_bulk,
				bulkThreshold: BULK_OPERATION_THRESHOLD,
				backupBaseDir: process.env.PLASTIC_BACKUP_DIR,
				audit: makeDestructiveAuditLogger('clean_stale'),
			});

			if (revertResult.status === 'blocked_bulk') {
				return errorResult(
					`Found ${staleFiles.length} stale checkouts (threshold: ${BULK_OPERATION_THRESHOLD}). ` +
					`Set confirm_bulk=true to proceed with mass revert.\n\n` +
					`First 10 files:\n` +
					staleFiles.slice(0, 10).map(p => `  - ${p}`).join('\n') +
					(staleFiles.length > 10 ? `\n  ... and ${staleFiles.length - 10} more` : ''),
				);
			}

			const reverted = revertResult.reverted;
			const backupPath = revertResult.backupPath;
			store.remove(reverted);
			notifyStateChanged('bpscm_clean_stale');

			const result: Record<string, unknown> = {
				revertedFiles: reverted.length,
				paths: reverted,
				breakdown: { staleCO: staleCO.length, staleCH: staleCH.length },
				skipped: { added: addedFiles, trulyChanged: changedFiles, unchangedCO: coFileCandidates.length - staleCO.length },
				message: `Reverted ${reverted.length} stale file(s) (${staleCO.length} stale CO + ${staleCH.length} stale CH). ` +
					`${coFileCandidates.length - staleCO.length} CO file(s) with real changes preserved. ` +
					`${addedFiles} added and ${changedFiles} truly changed file(s) left untouched.`,
			};
			if (revertResult.classification.criticalFiles.length > 0) {
				result.criticalFilesReverted = revertResult.classification.criticalFiles;
			}
			if (revertResult.unityReimportWarning) {
				result.unityReimportWarning = revertResult.unityReimportWarning;
			}
			if (backupPath) {
				result.backupPath = backupPath;
				result.backupNote = `Working copies backed up to ${backupPath}. To recover, call the bpscm_restore_backup MCP tool (if it isn't already loaded, request it via ToolSearch select:mcp__plastic-scm__bpscm_restore_backup).`;
			}
			return jsonResult(result);
		} catch (err) {
			audit('bpscm_clean_stale', 'error', { error: err instanceof Error ? err.message : String(err) });
			return errorResult(err instanceof Error ? err.message : String(err));
		}
		});
	},
);

// 19. bpscm_restore_backup — List, preview, and restore from automatic backups
server.registerTool(
	'bpscm_restore_backup',
	{
		title: 'Restore from Backup',
		description: `List, preview, and restore files from automatic pre-operation backups.

Backups are created automatically before destructive operations (undo_checkout, clean_stale).
Each backup contains:
- files/ — working-copy snapshots (the versions that were about to be lost)
- base/ — checked-in versions (what the file reverted to)
- manifest.json — metadata including file paths, change types, Unity GUIDs

ACTIONS:
- list: Show all backups for this workspace, newest first
- preview: Show the manifest for a specific backup (file list, sizes, GUIDs)
- restore: Copy backed-up working-copy files back to the workspace. Does NOT interact with Plastic SCM — you must then cm add / cm checkin as needed.`,
		inputSchema: z.object({
			action: z.enum(['list', 'preview', 'restore']).describe('Action to perform'),
			backup_id: z.string().optional().describe('Backup ID (directory name like "20260318-143000_undo_checkout"). Required for preview and restore.'),
			paths: z.array(z.string()).optional().describe('Specific file paths to restore. If omitted, all files in the backup are restored. Only used with action=restore.'),
		}),
	},
	async ({ action, backup_id, paths }) => {
		return withMcpLock(async () => {
			try {
				const wsRoot = mcpWorkspaceRoot();
				const wsName = (await backend().getCurrentBranch()) || 'unknown-workspace';

			if (action === 'list') {
				const backups = await listBackups(wsName, process.env.PLASTIC_BACKUP_DIR);
				if (backups.length === 0) {
					return textResult('No backups found for this workspace.');
				}
				return jsonResult({
					backups,
					message: `${backups.length} backup(s) found. Use action="preview" with a backup_id to see details.`,
				});
			}

			if (!backup_id) {
				return errorResult('backup_id is required for preview and restore actions.');
			}

			if (action === 'preview') {
				const manifest = await getBackupManifest(wsName, backup_id, process.env.PLASTIC_BACKUP_DIR);
				if (!manifest) {
					return errorResult(`Backup not found: ${backup_id}`);
				}
				return jsonResult({
					...manifest,
					message: `Backup contains ${manifest.totalFiles} file(s), ${manifest.unityCriticalFiles} Unity-critical. Use action="restore" to recover.`,
				});
			}

			if (action === 'restore') {
				audit('bpscm_restore_backup', 'restore_invoked', { backup_id, filterPaths: paths?.length ?? 'all' });
				const restored = await restoreBackup(wsName, wsRoot, backup_id, paths, process.env.PLASTIC_BACKUP_DIR);
				audit('bpscm_restore_backup', 'restore_completed', { restoredCount: restored.length });
				notifyStateChanged('bpscm_restore_backup');
				return jsonResult({
					restoredFiles: restored.length,
					paths: restored,
					message: `Restored ${restored.length} file(s) to workspace. These are now local modifications — use bpscm_status to see them, then bpscm_checkin to commit.`,
				});
			}

			return errorResult(`Unknown action: ${action}`);
		} catch (err) {
			return errorResult(err instanceof Error ? err.message : String(err));
		}
		});
	},
);

// ── Resources ────────────────────────────────────────────────────────

// bpscm://workspace/status — Current workspace status
server.registerResource(
	'workspace-status',
	'bpscm://workspace/status',
	{
		title: 'Workspace Status',
		description: 'Current pending changes and branch info',
		mimeType: 'application/json',
	},
	async (uri) => {
		try {
			const status = await backend().getStatus(true);
			const branch = await backend().getCurrentBranch();
			const changes = status.changes.map(c => ({
				path: c.path,
				type: c.changeType,
				staged: getService().isStaged(c.path),
			}));
			return {
				contents: [{
					uri: uri.href,
					text: JSON.stringify({ branch, changes, stagedCount: getService().getStagedPaths().length }, null, 2),
				}],
			};
		} catch (err) {
			process.stderr.write(`[resource:workspace-status] ${err instanceof Error ? err.message : String(err)}\n`);
			return { contents: [{ uri: uri.href, text: '{"error": "Failed to get status"}' }] };
		}
	},
);

// bpscm://workspace/branch — Current branch name
server.registerResource(
	'workspace-branch',
	'bpscm://workspace/branch',
	{
		title: 'Current Branch',
		description: 'The currently active branch',
		mimeType: 'text/plain',
	},
	async (uri) => {
		try {
			const branch = await backend().getCurrentBranch();
			return { contents: [{ uri: uri.href, text: branch ?? 'unknown' }] };
		} catch (err) {
			process.stderr.write(`[resource:workspace-branch] ${err instanceof Error ? err.message : String(err)}\n`);
			return { contents: [{ uri: uri.href, text: 'unknown' }] };
		}
	},
);

// bpscm://workspace/staged — Currently staged files
server.registerResource(
	'workspace-staged',
	'bpscm://workspace/staged',
	{
		title: 'Staged Files',
		description: 'Files currently staged for checkin',
		mimeType: 'application/json',
	},
	async (uri) => ({
		contents: [{
			uri: uri.href,
			text: JSON.stringify(getService().getStagedPaths(), null, 2),
		}],
	}),
);

// ── Prompts ──────────────────────────────────────────────────────────

// bpscm_commit_message — Generate a commit message from staged changes
server.registerPrompt(
	'bpscm_commit_message',
	{
		title: 'Generate Commit Message',
		description: 'Generate a commit message based on the current staged changes.',
		argsSchema: {
			style: z.enum(['conventional', 'descriptive', 'brief']).optional()
				.describe('Commit message style (default: conventional)'),
		},
	},
	async ({ style }) => {
		const status = await backend().getStatus(false);
		const staged = status.changes.filter(c => getService().isStaged(c.path));
		const changeList = staged.length > 0
			? staged.map(c => `- ${c.changeType}: ${c.path}`).join('\n')
			: status.changes.map(c => `- ${c.changeType}: ${c.path}`).join('\n');

		const styleGuide = style === 'brief'
			? 'Write a single-line commit message (max 72 chars).'
			: style === 'descriptive'
				? 'Write a descriptive commit message with a subject line and bullet-point body.'
				: 'Write a conventional commit message (feat/fix/refactor/docs/chore prefix) with a subject line.';

		return {
			messages: [{
				role: 'user' as const,
				content: {
					type: 'text' as const,
					text: `${styleGuide}\n\nChanged files:\n${changeList}\n\nGenerate only the commit message, no explanation.`,
				},
			}],
		};
	},
);

// bpscm_review_summary — Summarize changes for a code review
server.registerPrompt(
	'bpscm_review_summary',
	{
		title: 'Code Review Summary',
		description: 'Generate a summary of changes for a code review.',
		argsSchema: {
			branchName: z.string().describe('Branch to summarize'),
			limit: z.number().optional().describe('Max changesets to include (default: 20)'),
		},
	},
	async ({ branchName, limit }) => {
		const changesets = await backend().listChangesets(branchName, limit ?? 20);
		const summary = changesets.map(c =>
			`cs:${c.id} by ${c.owner} on ${c.date}: ${c.comment ?? '(no comment)'}`,
		).join('\n');

		return {
			messages: [{
				role: 'user' as const,
				content: {
					type: 'text' as const,
					text: `Summarize the following branch changes for a code review. Highlight key modifications, potential risks, and areas that need attention.\n\nBranch: ${branchName}\n\nChangesets:\n${summary}`,
				},
			}],
		};
	},
);

// ── Hybrid backend setup ─────────────────────────────────────────────

/**
 * Attempt to set up hybrid backend by resolving config from .plastic folder
 * and reading cached SSO token. Returns true if REST API is available.
 */
async function trySetupHybridBackend(workspacePath: string): Promise<boolean> {
	const config = resolveConfig(workspacePath);
	if (!config || !config.serverUrl || !config.organizationName) {
		process.stderr.write('No workspace config detected — REST API unavailable\n');
		return false;
	}

	const cachedToken = detectCachedToken();
	if (!cachedToken) {
		process.stderr.write('No cached SSO token — REST API unavailable\n');
		return false;
	}

	// Initialize detection-first config so getConfig() works without vscode
	initDetectedConfig(workspacePath);

	// Set up REST client with SSO token as Bearer auth
	try {
		const client = getClient();
		client.use({
			async onRequest({ request }: { request: Request }) {
				request.headers.set('Authorization', `Bearer ${cachedToken.token}`);
				return request;
			},
		});

		// Set org name hints (numeric server ID is most reliable for API calls)
		const wsInfo = detectWorkspace(workspacePath);
		if (wsInfo) {
			const hints: string[] = [];
			if (wsInfo.cloudServerId) hints.push(wsInfo.cloudServerId);
			if (wsInfo.organizationName) hints.push(wsInfo.organizationName);
			if (hints.length > 0) setOrgNameHints(hints);

			// The numeric cloud server ID is the only variant that works reliably
			// against the Plastic Cloud API. Set it as the resolved org name so
			// getOrgName() returns it instead of the slug (e.g. "head-first-studios-bv").
			if (wsInfo.cloudServerId) {
				setResolvedOrgName(wsInfo.cloudServerId);
			}
		}

		process.stderr.write(`REST API configured: org="${config.organizationName}", repo="${config.repositoryName}", user="${cachedToken.user}"\n`);
	} catch (err) {
		process.stderr.write(`REST client setup failed: ${err}\n`);
		return false;
	}

	setBackend(createHybridBackend(new CliBackend(mcpContext), new RestBackend()));
	return true;
}

// ── Main ─────────────────────────────────────────────────────────────

async function main() {
	const { workspace } = parseArgs();

	// Detect the cm binary first — `cm version` doesn't need a workspace root,
	// so we can probe before constructing the PlasticContext.
	const cmPath = await detectCm();
	if (!cmPath) {
		process.stderr.write('Error: cm CLI not found. Install Plastic SCM client tools.\n');
		process.exit(1);
	}

	// Build the MCP server's PlasticContext now that we have both pieces.
	// Tool handlers reference `mcpContext` directly via `mcpWorkspaceRoot()`
	// and pass it through to ctx-aware helpers (isFileStale, etc.). No
	// `setCmWorkspaceRoot` call — the context replaces the module global.
	mcpContext = createPlasticContext({ workspaceRoot: workspace, cmPath });

	const hybridReady = await trySetupHybridBackend(workspace);
	if (!hybridReady) {
		setBackend(new CliBackend(mcpContext));
	}
	process.stderr.write(`BetterPSCM MCP server started (${hybridReady ? 'hybrid' : 'CLI-only'} backend, workspace: ${workspace})\n`);

	// Connect via stdio
	const transport = new StdioServerTransport();
	await server.connect(transport);

	// Graceful shutdown on SIGTERM/SIGINT
	const shutdown = async () => {
		process.stderr.write('MCP server shutting down...\n');
		await server.close();
		process.exit(0);
	};
	process.on('SIGTERM', shutdown);
	process.on('SIGINT', shutdown);
}

main().catch(err => {
	process.stderr.write(`Fatal: ${err}\n`);
	process.exit(1);
});
