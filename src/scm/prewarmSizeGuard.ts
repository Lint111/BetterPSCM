/**
 * Skip-large-files guard for the diff prewarmer. Stats the working-copy file
 * before the warm callback runs and short-circuits when size exceeds the
 * configured cap.
 *
 * Why this lives outside `DiffPrewarmer`: the prewarmer is pure orchestration
 * (queue, dedupe, cancel) with no fs access — keeping it that way makes the
 * unit tests trivial. The size guard is the one piece that needs `fs.stat`,
 * so it's a separate testable helper that wraps the warm callback supplied
 * to the prewarmer.
 *
 * Behavior:
 *   - File missing or unreadable → skip silently (the user-click path would
 *     hit the same error and surface it; no need to log twice during prewarm).
 *   - File size > `maxBytes` → skip silently. `maxBytes` of 0 disables the
 *     guard entirely (treats every file as "small enough").
 *   - Otherwise → run the warm callback. Errors from the callback are NOT
 *     swallowed here — the prewarm queue handles those.
 */
import { stat } from 'fs/promises';
import { isAbsolute, join } from 'path';

export interface SizeGuardContext {
	workspaceRoot: string;
	relPath: string;
	maxBytes: number;
}

/**
 * Returns true if the working-copy file at `ctx.relPath` is within the size
 * cap. Returns false if the file is too large, doesn't exist, or can't be
 * stat'd.
 */
export async function shouldPrewarm(ctx: SizeGuardContext): Promise<boolean> {
	if (ctx.maxBytes <= 0) return true;
	const abs = isAbsolute(ctx.relPath) ? ctx.relPath : join(ctx.workspaceRoot, ctx.relPath);
	try {
		const st = await stat(abs);
		return st.size <= ctx.maxBytes;
	} catch {
		return false;
	}
}
