import { describe, it, expect, vi, beforeEach } from 'vitest';
import { window } from '../../mocks/vscode';

const logErrorMock = vi.fn();
const showMock = vi.fn();
vi.mock('../../../src/util/logger', () => ({
	logError: (...args: unknown[]) => logErrorMock(...args),
	getLogger: () => ({ show: showMock, appendLine: vi.fn() }),
}));

import { showErrorWithOutputAction } from '../../../src/util/errorToast';

describe('showErrorWithOutputAction', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('passes the user message + "View Output" button to showErrorMessage', () => {
		window.showErrorMessage.mockResolvedValue(undefined);
		showErrorWithOutputAction('Failed to foo: kaboom', new Error('kaboom'));
		expect(window.showErrorMessage).toHaveBeenCalledWith(
			'Failed to foo: kaboom',
			'View Output',
		);
	});

	it('logs the underlying error so the channel has context to show', () => {
		window.showErrorMessage.mockResolvedValue(undefined);
		const err = new Error('kaboom');
		showErrorWithOutputAction('Failed to foo: kaboom', err);
		expect(logErrorMock).toHaveBeenCalledWith('Failed to foo: kaboom', err);
	});

	it('focuses the output channel when the user clicks View Output', async () => {
		window.showErrorMessage.mockResolvedValue('View Output');
		// Await the chain to drain.
		showErrorWithOutputAction('Failed to foo', new Error('x'));
		// Two microtask flushes — toast resolution, then .then handler.
		await Promise.resolve();
		await Promise.resolve();
		expect(showMock).toHaveBeenCalled();
	});

	it('does not call logError when no error is supplied', () => {
		window.showErrorMessage.mockResolvedValue(undefined);
		showErrorWithOutputAction('A heads-up with no underlying error');
		expect(logErrorMock).not.toHaveBeenCalled();
	});
});
