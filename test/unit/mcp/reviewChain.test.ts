import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CodeReviewInfo, ReviewCommentInfo } from '../../../src/core/types';

vi.mock('../../../src/core/backend', () => {
	const mockBackend = {
		getCodeReview: vi.fn(),
		listCodeReviews: vi.fn(),
		getReviewComments: vi.fn(),
		resolveRevisionPaths: vi.fn(),
	};
	return {
		getBackend: vi.fn(() => mockBackend),
		__mockBackend: mockBackend,
	};
});

vi.mock('../../../src/util/logger', () => ({
	log: vi.fn(),
	logError: vi.fn(),
}));

const mockBackend = (await import('../../../src/core/backend') as any).__mockBackend;

import {
	buildChains,
	summarizeChain,
	getReviewSummary,
	getReviewChains,
} from '../../../src/mcp/reviewChain';

const review: CodeReviewInfo = {
	id: 100,
	title: 'Fix null checks',
	status: 'Under review',
	owner: 'alice@example.com',
	created: '2026-03-19T10:00:00',
	modified: '2026-03-19T12:00:00',
	targetType: 'Branch',
	targetSpec: '/main/feature-x',
	targetId: 50,
	commentsCount: 4,
	reviewers: [],
};

describe('buildChains', () => {
	it('groups a root with its replies in pre-order by timestamp', () => {
		const comments: ReviewCommentInfo[] = [
			{ id: 10, owner: 'a', text: 'Root', type: 'Question', timestamp: '2026-01-01T10:00:00', locationSpec: '200#42' },
			{ id: 11, owner: 'b', text: 'Reply 1', type: 'Comment', timestamp: '2026-01-01T11:00:00', parentCommentId: 10 },
			{ id: 12, owner: 'c', text: 'Reply 2', type: 'Comment', timestamp: '2026-01-01T12:00:00', parentCommentId: 10 },
			{ id: 13, owner: 'd', text: 'Nested', type: 'Comment', timestamp: '2026-01-01T11:30:00', parentCommentId: 11 },
		];
		const chains = buildChains(comments, new Map([[200, 'Foo.cs']]));

		expect(chains).toHaveLength(1);
		expect(chains[0].handle).toBe('10');
		expect(chains[0].anchor).toEqual({ filePath: 'Foo.cs', line: 42 });
		expect(chains[0].comments.map(c => c.id)).toEqual([10, 11, 13, 12]);
	});

	it('produces multiple chains for independent root comments', () => {
		const comments: ReviewCommentInfo[] = [
			{ id: 1, owner: 'a', text: 'A', type: 'Comment', timestamp: '2026-01-01T10:00:00' },
			{ id: 2, owner: 'b', text: 'B', type: 'Comment', timestamp: '2026-01-01T11:00:00' },
		];
		const chains = buildChains(comments, new Map());
		expect(chains).toHaveLength(2);
		expect(chains.map(c => c.handle)).toEqual(['1', '2']);
	});

	it('treats orphan replies (parent missing from input) as roots', () => {
		const comments: ReviewCommentInfo[] = [
			{ id: 5, owner: 'a', text: 'Orphan', type: 'Comment', timestamp: '2026-01-01T10:00:00', parentCommentId: 999 },
		];
		const chains = buildChains(comments, new Map());
		expect(chains).toHaveLength(1);
		expect(chains[0].handle).toBe('5');
	});

	it('omits anchor when revision path is unresolved', () => {
		const comments: ReviewCommentInfo[] = [
			{ id: 1, owner: 'a', text: 'No path', type: 'Comment', timestamp: '2026-01-01T10:00:00', locationSpec: '999#5' },
		];
		const chains = buildChains(comments, new Map());
		expect(chains[0].anchor).toBeUndefined();
	});

	it('keeps unanchored chains (general comments) instead of dropping them', () => {
		const comments: ReviewCommentInfo[] = [
			{ id: 1, owner: 'a', text: 'General note', type: 'Comment', timestamp: '2026-01-01T10:00:00' },
		];
		const chains = buildChains(comments, new Map());
		expect(chains).toHaveLength(1);
		expect(chains[0].anchor).toBeUndefined();
		expect(chains[0].comments[0].text).toBe('General note');
	});
});

describe('summarizeChain', () => {
	it('truncates preview to ~120 chars and collapses whitespace', () => {
		const longText = 'word '.repeat(100);
		const chain = buildChains(
			[{ id: 1, owner: 'a', text: longText, type: 'Comment', timestamp: '' }],
			new Map(),
		)[0];
		const summary = summarizeChain(chain);
		expect(summary.preview.length).toBeLessThanOrEqual(121);
		expect(summary.preview.endsWith('…')).toBe(true);
	});

	it('keeps short preview untouched', () => {
		const chain = buildChains(
			[{ id: 1, owner: 'a', text: 'short', type: 'Comment', timestamp: '' }],
			new Map(),
		)[0];
		expect(summarizeChain(chain).preview).toBe('short');
	});
});

describe('getReviewSummary', () => {
	beforeEach(() => vi.clearAllMocks());

	it('returns compact summaries with handles for every chain', async () => {
		mockBackend.getCodeReview.mockResolvedValue(review);
		mockBackend.getReviewComments.mockResolvedValue([
			{ id: 10, owner: 'a', text: 'Why static?', type: 'Question', timestamp: '2026-01-01T10:00:00', locationSpec: '200#42' },
			{ id: 11, owner: 'b', text: 'Because perf', type: 'Comment', timestamp: '2026-01-01T11:00:00', parentCommentId: 10 },
			{ id: 20, owner: 'c', text: 'Standalone', type: 'Comment', timestamp: '2026-01-01T12:00:00' },
		]);
		mockBackend.resolveRevisionPaths.mockResolvedValue(new Map([[200, 'Foo.cs']]));

		const result = await getReviewSummary({ reviewId: 100 });

		expect(result.totalChains).toBe(2);
		expect(result.totalComments).toBe(3);
		expect(result.chains).toHaveLength(2);
		expect(result.chains[0]).toMatchObject({ handle: '10', type: 'Question', preview: 'Why static?' });
		expect(result.chains[0].anchor).toEqual({ filePath: 'Foo.cs', line: 42 });
		expect(result.chains[1]).toMatchObject({ handle: '20', preview: 'Standalone' });
		expect(result.chains[1].anchor).toBeUndefined();
	});

	it('skips revision lookup when no comments are anchored', async () => {
		mockBackend.getCodeReview.mockResolvedValue(review);
		mockBackend.getReviewComments.mockResolvedValue([
			{ id: 1, owner: 'a', text: 'note', type: 'Comment', timestamp: '' },
		]);

		await getReviewSummary({ reviewId: 100 });

		expect(mockBackend.resolveRevisionPaths).not.toHaveBeenCalled();
	});

	it('finds a review by branch name', async () => {
		mockBackend.listCodeReviews.mockResolvedValue([review]);
		mockBackend.getReviewComments.mockResolvedValue([]);

		const result = await getReviewSummary({ branch: '/main/feature-x' });

		expect(result.review.id).toBe(100);
		expect(mockBackend.listCodeReviews).toHaveBeenCalledWith('all');
	});

	it('throws when neither reviewId nor branch is provided', async () => {
		await expect(getReviewSummary({})).rejects.toThrow('Provide either reviewId or branch');
	});
});

describe('getReviewChains', () => {
	beforeEach(() => vi.clearAllMocks());

	it('returns only the requested chains and reports missing handles', async () => {
		mockBackend.getCodeReview.mockResolvedValue(review);
		mockBackend.getReviewComments.mockResolvedValue([
			{ id: 10, owner: 'a', text: 'A root', type: 'Question', timestamp: '2026-01-01T10:00:00', locationSpec: '200#1' },
			{ id: 20, owner: 'b', text: 'B root', type: 'Comment', timestamp: '2026-01-01T11:00:00' },
			{ id: 21, owner: 'c', text: 'B reply', type: 'Comment', timestamp: '2026-01-01T11:30:00', parentCommentId: 20 },
		]);
		mockBackend.resolveRevisionPaths.mockResolvedValue(new Map([[200, 'Foo.cs']]));

		const result = await getReviewChains({ reviewId: 100, handles: ['20', '999'] });

		expect(result.reviewId).toBe(100);
		expect(result.chains).toHaveLength(1);
		expect(result.chains[0].handle).toBe('20');
		expect(result.chains[0].comments.map(c => c.id)).toEqual([20, 21]);
		expect(result.missingHandles).toEqual(['999']);
	});

	it('throws when no handles are provided', async () => {
		await expect(getReviewChains({ reviewId: 100, handles: [] })).rejects.toThrow('At least one chain handle');
	});
});
