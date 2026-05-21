/**
 * F13 — protectedPaths check.
 *
 * Pulled into its own module so the MCP server's bpscm_merge handler stays
 * thin and the rules below are unit-testable in isolation. The handler is
 * the only consumer for now.
 */

import type { MergeReport } from '../core/types';
import { matchesAnyGlob } from './glob';

/**
 * Pull every "deletion" path out of a MergeReport. cm reports deletions
 * through:
 *   - APPLY|DEL entries (folded into sourceOnlyChanges with type='deleted')
 *   - directoryOps strings beginning with "DEL " / "DELETE " / "DELETED "
 *
 * We collect both so a `docs/**` glob can match either form.
 */
export function collectDeletionPaths(report: MergeReport): string[] {
	const out: string[] = [];
	for (const change of report.sourceOnlyChanges) {
		if (change.type === 'deleted') out.push(change.path);
	}
	for (const dirOp of report.directoryOps) {
		const m = dirOp.match(/^(?:DEL|DELETE|DELETED)\s+(.+)$/i);
		if (m) out.push(m[1]);
	}
	return out;
}

/**
 * Run the protectedPaths check against a preview report. Returns the list of
 * deletion paths that matched at least one glob pattern. Empty array means
 * no protection-rule violation.
 */
export function findProtectedPathViolations(
	report: MergeReport,
	patterns: string[] | undefined,
): string[] {
	if (!patterns || patterns.length === 0) return [];
	const deletions = collectDeletionPaths(report);
	return deletions.filter((p) => matchesAnyGlob(p, patterns));
}
