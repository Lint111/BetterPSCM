import * as vscode from 'vscode';
import { getLogger, logError } from './logger';

/**
 * Show an error toast with a "View Output" follow-up that focuses the
 * "Plastic SCM" output channel.
 *
 * P11 (0.5.3): every command-handler catch block was bare
 * `showErrorMessage('Foo failed: <message>')` — useful, but the full stack /
 * surrounding context lived in the output channel and the user had to know
 * to open View → Output → Plastic SCM. With this helper the relevant
 * channel is one click away.
 *
 * Also logs the underlying error so the channel has something to show when
 * the user clicks through.
 *
 *   - `userMessage` — the human-facing message ("Failed to checkin: …").
 *   - `error` — the underlying Error / unknown; logged with `logError`.
 */
export function showErrorWithOutputAction(userMessage: string, error?: unknown): void {
	if (error !== undefined) logError(userMessage, error);
	// `showErrorMessage` is a Thenable in real VS Code, but test mocks
	// frequently return undefined when no mockResolvedValue was configured.
	// Guard so the util doesn't crash the catch block we were called from.
	const result = vscode.window.showErrorMessage(userMessage, 'View Output') as
		| Thenable<string | undefined>
		| undefined;
	if (result && typeof (result as { then?: unknown }).then === 'function') {
		void result.then((action) => {
			if (action === 'View Output') {
				getLogger().show?.();
			}
		});
	}
}
