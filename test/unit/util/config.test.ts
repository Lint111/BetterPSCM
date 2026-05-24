import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as vscode from '../../mocks/vscode';
import { workspace } from '../../mocks/vscode';

vi.mock('../../../src/core/cmCli', () => ({
	isCmAvailable: vi.fn(() => false),
}));

import { isCmAvailable } from '../../../src/core/cmCli';
import { getConfig, isConfigured, setVscModule } from '../../../src/util/config';

const mockIsCmAvailable = vi.mocked(isCmAvailable);

describe('getConfig', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Ensure vscode mock is injected (require('vscode') may not resolve in test env)
		setVscModule(vscode as any);
	});

	it('returns config with defaults', () => {
		const cfg = getConfig();
		expect(cfg.pollInterval).toBe(3000);
		expect(cfg.showPrivateFiles).toBe(true);
		expect(cfg.mcpEnabled).toBe(false);
	});

	it('exposes cache.prewarm defaults', () => {
		const cfg = getConfig();
		expect(cfg.cachePrewarmEnabled).toBe(true);
		expect(cfg.cachePrewarmConcurrency).toBe(2);
		expect(cfg.cachePrewarmMaxFileBytes).toBe(1_048_576);
		expect(cfg.cachePrewarmHistoryWindow).toBe(10);
	});

	it('clamps prewarm concurrency into [1, 6]', () => {
		workspace.getConfiguration.mockReturnValue({
			get: (key: string, def?: unknown) => {
				if (key === 'bpscm.cache.prewarm.concurrency') return 99;
				return def;
			},
		} as any);
		expect(getConfig().cachePrewarmConcurrency).toBe(6);

		workspace.getConfiguration.mockReturnValue({
			get: (key: string, def?: unknown) => {
				if (key === 'bpscm.cache.prewarm.concurrency') return 0;
				return def;
			},
		} as any);
		expect(getConfig().cachePrewarmConcurrency).toBe(1);
	});

	it('clamps prewarm historyWindow into [1, 100]', () => {
		workspace.getConfiguration.mockReturnValue({
			get: (key: string, def?: unknown) => {
				if (key === 'bpscm.cache.prewarm.historyWindow') return 9999;
				return def;
			},
		} as any);
		expect(getConfig().cachePrewarmHistoryWindow).toBe(100);

		workspace.getConfiguration.mockReturnValue({
			get: (key: string, def?: unknown) => {
				if (key === 'bpscm.cache.prewarm.historyWindow') return -5;
				return def;
			},
		} as any);
		expect(getConfig().cachePrewarmHistoryWindow).toBe(1);
	});

	it('floors prewarm maxFileBytes at 0', () => {
		workspace.getConfiguration.mockReturnValue({
			get: (key: string, def?: unknown) => {
				if (key === 'bpscm.cache.prewarm.maxFileBytes') return -100;
				return def;
			},
		} as any);
		expect(getConfig().cachePrewarmMaxFileBytes).toBe(0);
	});

	it('falls back to default when prewarm concurrency is NaN', () => {
		workspace.getConfiguration.mockReturnValue({
			get: (key: string, def?: unknown) => {
				if (key === 'bpscm.cache.prewarm.concurrency') return Number.NaN;
				return def;
			},
		} as any);
		expect(getConfig().cachePrewarmConcurrency).toBe(1);
	});
});

describe('isConfigured', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockIsCmAvailable.mockReturnValue(false);
		setVscModule(vscode as any);
	});

	it('returns false when nothing is configured', () => {
		expect(isConfigured()).toBe(false);
	});

	it('returns true when cm CLI is available', () => {
		mockIsCmAvailable.mockReturnValue(true);
		expect(isConfigured()).toBe(true);
	});

	it('returns true when REST API settings are present', () => {
		workspace.getConfiguration.mockReturnValue({
			get: (key: string, def?: unknown) => {
				if (key === 'bpscm.serverUrl') return 'https://example.com';
				if (key === 'bpscm.organizationName') return 'my-org';
				return def;
			},
		} as any);

		expect(isConfigured()).toBe(true);
	});
});
