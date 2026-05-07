import { getBackend } from '../core/backend';
import type { CodeReviewInfo, ReviewCommentInfo, ReviewCommentType } from '../core/types';

/**
 * Token-efficient code review access. Plastic reviews can accumulate dozens of
 * comments — pulling the full audit into an agent context can swamp the budget
 * and trigger filtering on environments that cap tool output size.
 *
 * The chain pipeline gives agents a two-step access pattern:
 *   1. `getReviewSummary` — review metadata + one short summary per chain
 *      (root id as handle, anchor file:line if any, type, ~120-char preview).
 *   2. `getReviewChains` — full text of selected chains, fetched by handle.
 *
 * A "chain" is a reply tree: one root comment (no parentCommentId, or a parent
 * that isn't in the result set) plus all its descendants linked by
 * parentCommentId. Both anchored (file:line) and unanchored (general) chains
 * are included — the audit pipeline drops unanchored ones, which lost context.
 */

export interface ChainAnchor {
	filePath: string;
	line: number;
}

export interface ChainComment {
	id: number;
	owner: string;
	type: ReviewCommentType;
	text: string;
	timestamp: string;
	parentCommentId?: number;
}

export interface ReviewChain {
	/** Root comment id, stringified — opaque handle for `getReviewChains`. */
	handle: string;
	rootId: number;
	anchor?: ChainAnchor;
	/** Root comment first, then descendants in pre-order by timestamp. */
	comments: ChainComment[];
}

export interface ReviewChainSummary {
	handle: string;
	anchor?: ChainAnchor;
	type: ReviewCommentType;
	preview: string;
}

export interface ReviewSummaryResult {
	review: CodeReviewInfo;
	chains: ReviewChainSummary[];
	totalChains: number;
	totalComments: number;
}

export interface ReviewChainsResult {
	reviewId: number;
	chains: ReviewChain[];
	missingHandles: string[];
}

const PREVIEW_CHARS = 120;

function parseLocationSpec(spec: string | undefined): { revisionId: number; line: number } | undefined {
	if (!spec) return undefined;
	const sep = spec.indexOf('#');
	if (sep < 0) return undefined;
	const revisionId = parseInt(spec.substring(0, sep), 10);
	const line = parseInt(spec.substring(sep + 1), 10);
	if (isNaN(revisionId) || isNaN(line)) return undefined;
	return { revisionId, line };
}

function makePreview(text: string): string {
	const trimmed = (text ?? '').replace(/\s+/g, ' ').trim();
	if (trimmed.length <= PREVIEW_CHARS) return trimmed;
	return trimmed.substring(0, PREVIEW_CHARS) + '…';
}

/**
 * Group raw review comments into reply-tree chains. A chain's root is any
 * comment whose parentCommentId is missing or not present in the input set
 * (defensive — we still surface orphaned replies as roots rather than dropping
 * them). Within a chain, descendants are emitted in timestamp order via a
 * pre-order walk so reply context stays readable.
 */
export function buildChains(
	comments: ReviewCommentInfo[],
	pathByRevision: Map<number, string>,
): ReviewChain[] {
	const byId = new Map<number, ReviewCommentInfo>();
	for (const c of comments) byId.set(c.id, c);

	const childrenOf = new Map<number, ReviewCommentInfo[]>();
	const roots: ReviewCommentInfo[] = [];
	for (const c of comments) {
		if (c.parentCommentId !== undefined && byId.has(c.parentCommentId)) {
			const arr = childrenOf.get(c.parentCommentId) ?? [];
			arr.push(c);
			childrenOf.set(c.parentCommentId, arr);
		} else {
			roots.push(c);
		}
	}

	const sortByTimestamp = (a: ReviewCommentInfo, b: ReviewCommentInfo) =>
		a.timestamp.localeCompare(b.timestamp);

	for (const arr of childrenOf.values()) arr.sort(sortByTimestamp);
	roots.sort(sortByTimestamp);

	function walk(rootId: number, into: ReviewCommentInfo[]): void {
		const node = byId.get(rootId);
		if (!node) return;
		into.push(node);
		for (const child of childrenOf.get(rootId) ?? []) walk(child.id, into);
	}

	return roots.map(root => {
		const list: ReviewCommentInfo[] = [];
		walk(root.id, list);

		const loc = parseLocationSpec(root.locationSpec);
		const anchorPath = loc ? pathByRevision.get(loc.revisionId) : undefined;
		const anchor: ChainAnchor | undefined =
			loc && anchorPath ? { filePath: anchorPath, line: loc.line } : undefined;

		return {
			handle: String(root.id),
			rootId: root.id,
			anchor,
			comments: list.map(c => ({
				id: c.id,
				owner: c.owner,
				type: c.type,
				text: c.text,
				timestamp: c.timestamp,
				parentCommentId: c.parentCommentId,
			})),
		};
	});
}

export function summarizeChain(chain: ReviewChain): ReviewChainSummary {
	const root = chain.comments[0];
	return {
		handle: chain.handle,
		anchor: chain.anchor,
		type: root.type,
		preview: makePreview(root.text),
	};
}

interface ResolveParams {
	reviewId?: number;
	branch?: string;
}

async function resolveReview(params: ResolveParams): Promise<CodeReviewInfo> {
	const { reviewId, branch } = params;
	if (!reviewId && !branch) {
		throw new Error('Provide either reviewId or branch');
	}
	const backend = getBackend();
	if (reviewId) {
		return backend.getCodeReview(reviewId);
	}
	const all = await backend.listCodeReviews('all');
	const match = all.find(r => r.targetSpec === branch);
	if (!match) {
		throw new Error(`No code review found targeting branch "${branch}"`);
	}
	return match;
}

async function fetchChains(review: CodeReviewInfo): Promise<{
	chains: ReviewChain[];
	totalComments: number;
}> {
	const backend = getBackend();
	const rawComments = await backend.getReviewComments(review.id);

	const revisionIds = new Set<number>();
	for (const c of rawComments) {
		const loc = parseLocationSpec(c.locationSpec);
		if (loc) revisionIds.add(loc.revisionId);
	}

	const pathByRevision = revisionIds.size > 0
		? await backend.resolveRevisionPaths([...revisionIds])
		: new Map<number, string>();

	const chains = buildChains(rawComments, pathByRevision);
	return { chains, totalComments: rawComments.length };
}

export async function getReviewSummary(params: ResolveParams): Promise<ReviewSummaryResult> {
	const review = await resolveReview(params);
	const { chains, totalComments } = await fetchChains(review);
	return {
		review,
		chains: chains.map(summarizeChain),
		totalChains: chains.length,
		totalComments,
	};
}

export async function getReviewChains(
	params: ResolveParams & { handles: string[] },
): Promise<ReviewChainsResult> {
	if (!Array.isArray(params.handles) || params.handles.length === 0) {
		throw new Error('At least one chain handle is required');
	}
	const review = await resolveReview(params);
	const { chains } = await fetchChains(review);

	const wanted = new Set(params.handles);
	const matched = chains.filter(c => wanted.has(c.handle));
	const found = new Set(matched.map(c => c.handle));
	const missingHandles = params.handles.filter(h => !found.has(h));

	return { reviewId: review.id, chains: matched, missingHandles };
}
