import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PrewarmQueue } from '../../../src/util/prewarmQueue';
import { logError } from '../../../src/util/logger';

vi.mock('../../../src/util/logger', () => ({
	log: vi.fn(),
	logError: vi.fn(),
}));

/** Deferred promise helper — lets a test hold a task open until release(). */
function defer<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

describe('PrewarmQueue', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('runs a single task to completion', async () => {
		const queue = new PrewarmQueue<string>();
		const task = vi.fn().mockResolvedValue('ok');
		await queue.enqueue('a', task);
		expect(task).toHaveBeenCalledTimes(1);
		expect(queue.size).toBe(0);
	});

	it('returns the same promise when enqueuing a duplicate key', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 1 });
		const gate = defer();
		const taskA1 = vi.fn().mockImplementation(() => gate.promise);
		const taskA2 = vi.fn().mockResolvedValue(undefined);

		const p1 = queue.enqueue('a', taskA1);
		const p2 = queue.enqueue('a', taskA2);

		expect(p1).toBe(p2);
		expect(taskA2).not.toHaveBeenCalled();

		gate.resolve();
		await p1;
		expect(taskA1).toHaveBeenCalledTimes(1);
		expect(taskA2).not.toHaveBeenCalled();
	});

	it('respects concurrency cap', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 2 });
		const gates = [defer(), defer(), defer()];
		const tasks = gates.map(g => vi.fn().mockImplementation(() => g.promise));

		queue.enqueue('a', tasks[0]);
		queue.enqueue('b', tasks[1]);
		queue.enqueue('c', tasks[2]);

		// Yield so the queue can start the first two tasks.
		await Promise.resolve();
		await Promise.resolve();

		expect(tasks[0]).toHaveBeenCalledTimes(1);
		expect(tasks[1]).toHaveBeenCalledTimes(1);
		expect(tasks[2]).not.toHaveBeenCalled();
		expect(queue.running).toBe(2);
		expect(queue.pending).toBe(1);

		gates[0].resolve();
		// Let microtasks settle so task 'a' fully settles and 'c' starts.
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(tasks[2]).toHaveBeenCalledTimes(1);

		gates[1].resolve();
		gates[2].resolve();
		await Promise.all([
			queue.enqueue('a', vi.fn()), // already settled, returns immediately
		]);
	});

	it('boost moves a queued task to the head of the queue', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 1 });
		const gate0 = defer();
		const finishOrder: string[] = [];

		const tA = vi.fn().mockImplementation(async () => { await gate0.promise; finishOrder.push('a'); });
		const tB = vi.fn().mockImplementation(async () => { finishOrder.push('b'); });
		const tC = vi.fn().mockImplementation(async () => { finishOrder.push('c'); });

		queue.enqueue('a', tA); // starts immediately (concurrency=1)
		queue.enqueue('b', tB); // queued
		queue.enqueue('c', tC); // queued
		queue.boost('c');       // c jumps b

		gate0.resolve();
		// Drain microtasks until everything settles.
		for (let i = 0; i < 10 && queue.size > 0; i++) await Promise.resolve();

		expect(finishOrder).toEqual(['a', 'c', 'b']);
	});

	it('boost returns the in-flight promise for a running key', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 1 });
		const gate = defer();
		const task = vi.fn().mockImplementation(() => gate.promise);

		const p = queue.enqueue('a', task);
		await Promise.resolve(); // let it start
		const boosted = queue.boost('a');
		expect(boosted).toBe(p);

		gate.resolve();
		await p;
	});

	it('boost returns undefined for an unknown key', () => {
		const queue = new PrewarmQueue<string>();
		expect(queue.boost('missing')).toBeUndefined();
	});

	it('cancel removes a queued task before it runs', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 1 });
		const gate = defer();
		const tA = vi.fn().mockImplementation(() => gate.promise);
		const tB = vi.fn().mockResolvedValue(undefined);

		queue.enqueue('a', tA);
		const pB = queue.enqueue('b', tB);

		expect(queue.cancel('b')).toBe(true);
		expect(queue.has('b')).toBe(false);

		gate.resolve();
		await pB; // resolves even though it was cancelled
		expect(tB).not.toHaveBeenCalled();
	});

	it('cancel of a running task is a no-op (returns false)', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 1 });
		const gate = defer();
		const task = vi.fn().mockImplementation(() => gate.promise);

		const p = queue.enqueue('a', task);
		await Promise.resolve();
		expect(queue.cancel('a')).toBe(false);

		gate.resolve();
		await p;
	});

	it('swallows task errors and logs them via logError', async () => {
		const queue = new PrewarmQueue<string>({ name: 'TestQ' });
		const err = new Error('boom');
		const task = vi.fn().mockRejectedValue(err);

		await queue.enqueue('a', task);

		expect(logError).toHaveBeenCalledTimes(1);
		const [msg, passedErr] = (logError as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
		expect(msg).toContain('TestQ');
		expect(msg).toContain('a');
		expect(passedErr).toBe(err);
	});

	it('continues processing after a task throws', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 1 });
		const tA = vi.fn().mockRejectedValue(new Error('fail'));
		const tB = vi.fn().mockResolvedValue(undefined);

		await queue.enqueue('a', tA);
		await queue.enqueue('b', tB);

		expect(tA).toHaveBeenCalledTimes(1);
		expect(tB).toHaveBeenCalledTimes(1);
	});

	it('drops oldest queued entry when maxQueueSize is exceeded', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 1, maxQueueSize: 2 });
		const gate = defer();
		const tA = vi.fn().mockImplementation(() => gate.promise);
		const tB = vi.fn().mockResolvedValue(undefined);
		const tC = vi.fn().mockResolvedValue(undefined);
		const tD = vi.fn().mockResolvedValue(undefined);

		queue.enqueue('a', tA); // running
		const pB = queue.enqueue('b', tB); // queued
		const pC = queue.enqueue('c', tC); // queued (queue at capacity)
		queue.enqueue('d', tD); // pushes 'b' out

		expect(queue.has('b')).toBe(false);
		await pB; // resolves immediately because it was dropped

		gate.resolve();
		// Let remaining tasks drain.
		for (let i = 0; i < 10 && queue.size > 0; i++) await Promise.resolve();

		expect(tB).not.toHaveBeenCalled();
		expect(tC).toHaveBeenCalledTimes(1);
		expect(tD).toHaveBeenCalledTimes(1);
		await pC;
	});

	it('clear cancels queued tasks without disturbing running ones', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 1 });
		const gate = defer();
		const tA = vi.fn().mockImplementation(() => gate.promise);
		const tB = vi.fn().mockResolvedValue(undefined);

		const pA = queue.enqueue('a', tA);
		const pB = queue.enqueue('b', tB);

		queue.clear();
		expect(queue.has('a')).toBe(true);  // still running
		expect(queue.has('b')).toBe(false); // cancelled

		gate.resolve();
		await Promise.all([pA, pB]);
		expect(tB).not.toHaveBeenCalled();
	});

	it('dispose stops accepting new work', async () => {
		const queue = new PrewarmQueue<string>();
		queue.dispose();

		const task = vi.fn().mockResolvedValue(undefined);
		await queue.enqueue('a', task);
		expect(task).not.toHaveBeenCalled();
	});

	it('waitForIdle resolves once every queued and running task has settled', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 2 });
		const gates = [defer(), defer(), defer()];
		gates.forEach((g, i) => queue.enqueue(`k${i}`, () => g.promise));

		let idle = false;
		const idlePromise = queue.waitForIdle().then(() => { idle = true; });

		await Promise.resolve();
		await Promise.resolve();
		expect(idle).toBe(false);

		gates[0].resolve();
		gates[1].resolve();
		gates[2].resolve();
		await idlePromise;
		expect(idle).toBe(true);
		expect(queue.size).toBe(0);
	});

	it('waitForIdle picks up tasks enqueued during the wait', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 1 });
		const g0 = defer();
		const g1 = defer();
		queue.enqueue('a', () => g0.promise);

		const idlePromise = queue.waitForIdle();
		// Enqueue a second task BEFORE the first settles — waitForIdle should
		// roll into the next wave and wait for it too.
		queue.enqueue('b', () => g1.promise);

		g0.resolve();
		// Let microtasks settle so 'a' transitions and 'b' starts.
		for (let i = 0; i < 5; i++) await Promise.resolve();
		g1.resolve();
		await idlePromise;
		expect(queue.size).toBe(0);
	});

	it('reports accurate size, pending, running counters', async () => {
		const queue = new PrewarmQueue<string>({ concurrency: 2 });
		const gates = [defer(), defer(), defer()];
		gates.forEach((g, i) => queue.enqueue(`k${i}`, () => g.promise));

		await Promise.resolve();
		await Promise.resolve();
		expect(queue.size).toBe(3);
		expect(queue.running).toBe(2);
		expect(queue.pending).toBe(1);

		gates[0].resolve();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(queue.running).toBe(2);
		expect(queue.pending).toBe(0);

		gates[1].resolve();
		gates[2].resolve();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(queue.size).toBe(0);
	});
});
