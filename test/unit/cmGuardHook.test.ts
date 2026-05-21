/**
 * Tests for the Claude Code PreToolUse Bash hook. Three areas:
 *   1. shellParse — tokenizing commands and locating cm/cm.exe invocations.
 *   2. cmGuardHook.evaluateCommand — verdict logic given a parsed command.
 *   3. install-hook — idempotent install/uninstall on synthetic settings JSON.
 *
 * The scripts/ directory ships pure CommonJS (no TS, no bundling) so the
 * hook works on end-user machines without a build step. We `require()` them
 * directly via createRequire so the relative paths stay stable.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

const projectRequire = createRequire(path.resolve(__dirname, '../../package.json'));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const shellParse: any = projectRequire('./scripts/shellParse.js');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hook: any = projectRequire('./scripts/cmGuardHook.js');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const installer: any = projectRequire('./scripts/install-hook.js');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const guard: any = projectRequire('./dist/cmGuard.js');

describe('shellParse.tokenize', () => {
	it('tokenizes a simple command', () => {
		const toks = shellParse.tokenize('cm diff foo');
		expect(toks.map((t: { kind: string; text: string }) => [t.kind, t.text])).toEqual([
			['word', 'cm'],
			['word', 'diff'],
			['word', 'foo'],
		]);
	});

	it('handles pipes', () => {
		const toks = shellParse.tokenize('cm diff foo | tee log');
		expect(toks.map((t: { kind: string; text: string }) => t.text)).toEqual([
			'cm', 'diff', 'foo', '|', 'tee', 'log',
		]);
	});

	it('handles && and ||', () => {
		const toks = shellParse.tokenize('cd /tmp && cm.exe diff foo || echo fail');
		const seps = toks.filter((t: { kind: string }) => t.kind === 'sep').map((t: { text: string }) => t.text);
		expect(seps).toEqual(['&&', '||']);
	});

	it('preserves quoted strings as opaque atoms (no internal tokenization)', () => {
		const toks = shellParse.tokenize('echo "cm diff foo"');
		expect(toks.map((t: { text: string }) => t.text)).toEqual(['echo', 'cm diff foo']);
	});

	it('handles single quotes literally', () => {
		const toks = shellParse.tokenize("echo 'cm diff foo'");
		expect(toks.map((t: { text: string }) => t.text)).toEqual(['echo', 'cm diff foo']);
	});

	it('preserves backslash escapes', () => {
		const toks = shellParse.tokenize('cm diff foo\\ bar');
		expect(toks.map((t: { text: string }) => t.text)).toEqual(['cm', 'diff', 'foo bar']);
	});

	it('handles env-var prefixes', () => {
		const toks = shellParse.tokenize('PATH=/x:/y cm diff foo');
		expect(toks.map((t: { text: string }) => t.text)).toEqual(['PATH=/x:/y', 'cm', 'diff', 'foo']);
	});
});

describe('shellParse.findCmInvocations', () => {
	it('finds a single bare cm invocation', () => {
		const { segments } = shellParse.findCmInvocations('cm diff foo');
		expect(segments).toHaveLength(1);
		expect(segments[0].args).toEqual(['diff', 'foo']);
		expect(segments[0].cmTokenText).toBe('cm');
	});

	it('finds cm.exe', () => {
		const { segments } = shellParse.findCmInvocations('cm.exe status --machinereadable');
		expect(segments).toHaveLength(1);
		expect(segments[0].cmTokenText).toBe('cm.exe');
		expect(segments[0].args).toEqual(['status', '--machinereadable']);
	});

	it('finds an absolute-path cm.exe', () => {
		const { segments } = shellParse.findCmInvocations('"/mnt/c/Program Files/PlasticSCM5/client/cm.exe" diff foo');
		expect(segments).toHaveLength(1);
		expect(segments[0].cmTokenText).toContain('cm.exe');
		expect(segments[0].args).toEqual(['diff', 'foo']);
	});

	it('finds cm after an env-var prefix', () => {
		const { segments } = shellParse.findCmInvocations('PATH=/x:/y cm diff foo');
		expect(segments).toHaveLength(1);
		expect(segments[0].args).toEqual(['diff', 'foo']);
	});

	it('finds cm after && separator', () => {
		const { segments } = shellParse.findCmInvocations('cd /tmp && cm diff foo');
		expect(segments).toHaveLength(1);
		expect(segments[0].args).toEqual(['diff', 'foo']);
	});

	it('finds the cm invocation inside a pipeline', () => {
		const { segments } = shellParse.findCmInvocations('cm diff foo | tee log');
		expect(segments).toHaveLength(1);
		expect(segments[0].args).toEqual(['diff', 'foo']);
	});

	it('does not match cm inside a quoted string', () => {
		const { segments } = shellParse.findCmInvocations('echo "cm diff foo"');
		expect(segments).toHaveLength(0);
	});

	it('does not match cm as an argument to another command', () => {
		const { segments } = shellParse.findCmInvocations('grep cm log');
		expect(segments).toHaveLength(0);
	});

	it('does not confuse `cmd` for `cm`', () => {
		const { segments } = shellParse.findCmInvocations('cmd /c whatever');
		expect(segments).toHaveLength(0);
	});

	it('finds multiple cm invocations in a chained command', () => {
		const { segments } = shellParse.findCmInvocations('cm status && cm diff foo');
		expect(segments).toHaveLength(2);
		expect(segments[0].args).toEqual(['status']);
		expect(segments[1].args).toEqual(['diff', 'foo']);
	});
});

describe('shellParse.replaceSegmentArgs', () => {
	it('replaces args while preserving env prefix', () => {
		const cmd = 'PATH=/x:/y cm diff foo';
		const { segments } = shellParse.findCmInvocations(cmd);
		const out = shellParse.replaceSegmentArgs(cmd, segments[0], ['diff', '--format={path}', 'foo']);
		// shellQuote wraps the whole `--format={path}` token in single quotes because
		// `{` and `}` aren't in the safe-char set. That's correct shell-safe behavior.
		expect(out).toBe("PATH=/x:/y cm diff '--format={path}' foo");
	});

	it('replaces args while preserving pipeline tail', () => {
		const cmd = 'cm diff foo | tee log';
		const { segments } = shellParse.findCmInvocations(cmd);
		const out = shellParse.replaceSegmentArgs(cmd, segments[0], ['diff', '--xml', 'foo']);
		expect(out).toBe('cm diff --xml foo | tee log');
	});

	it('adds a leading space when original had no args', () => {
		const cmd = 'cm';
		const { segments } = shellParse.findCmInvocations(cmd);
		const out = shellParse.replaceSegmentArgs(cmd, segments[0], ['status', '--machinereadable']);
		expect(out).toBe('cm status --machinereadable');
	});
});

describe('cmGuardHook.evaluateCommand', () => {
	it('passes commands with no cm invocation', () => {
		const r = hook.evaluateCommand('git status && echo done', guard);
		expect(r.decision).toBe('pass');
	});

	it('passes a properly-formed cm status', () => {
		const r = hook.evaluateCommand('cm status --machinereadable', guard);
		expect(r.decision).toBe('pass');
	});

	it('denies cm gui with a clear reason', () => {
		const r = hook.evaluateCommand('cm gui', guard);
		expect(r.decision).toBe('deny');
		expect(r.reason).toContain('stall');
		expect(r.reason).toContain('headless');
	});

	it('denies cm diff <path> and suggests a rewrite', () => {
		const r = hook.evaluateCommand('cm.exe diff /path/foo', guard);
		expect(r.decision).toBe('deny');
		expect(r.reason).toContain('--format');
		// shellQuote wraps the format flag because it contains `{` `}` `|`.
		expect(r.rewritten).toContain("'--format={path}|{status}'");
		expect(r.rewritten).toContain('/path/foo');
	});

	it('denies cm merge without machine-readable flags and shows the safe form', () => {
		const r = hook.evaluateCommand('cm merge br:/main --to=br:/feat', guard);
		expect(r.decision).toBe('deny');
		expect(r.rewritten).toContain('--machinereadable');
		expect(r.rewritten).toContain('--fieldseparator');
	});

	it('does not match cm inside a quoted string', () => {
		const r = hook.evaluateCommand('echo "cm diff foo"', guard);
		expect(r.decision).toBe('pass');
	});

	it('handles missing guard module as fail-open pass', () => {
		const r = hook.evaluateCommand('cm gui', null);
		expect(r.decision).toBe('pass');
		expect(r.why).toContain('guard module not built');
	});
});

describe('install-hook idempotence', () => {
	let tmpDir: string;
	let settingsPath: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bpscm-installhook-'));
		settingsPath = path.join(tmpDir, '.claude', 'settings.json');
	});

	function readSettings(): Record<string, unknown> {
		if (!fs.existsSync(settingsPath)) return {};
		return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
	}

	function writeSettings(s: Record<string, unknown>): void {
		fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
		fs.writeFileSync(settingsPath, JSON.stringify(s, null, 2));
	}

	it('install creates the hook entry when settings is empty', () => {
		const settings: Record<string, unknown> = {};
		const changed = installer.installHook(settings);
		expect(changed).toBe(true);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const preToolUse = (settings as any).hooks?.PreToolUse;
		expect(preToolUse).toHaveLength(1);
		expect(preToolUse[0].matcher).toBe('Bash');
		expect(preToolUse[0].hooks[0].command).toContain('cmGuardHook.js');
	});

	it('install is idempotent — running twice does not duplicate', () => {
		const settings: Record<string, unknown> = {};
		installer.installHook(settings);
		const changed = installer.installHook(settings);
		expect(changed).toBe(false);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const preToolUse = (settings as any).hooks?.PreToolUse;
		expect(preToolUse[0].hooks).toHaveLength(1);
	});

	it('install preserves existing user hooks', () => {
		const settings: Record<string, unknown> = {
			hooks: {
				PreToolUse: [
					{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo write' }] },
				],
			},
		};
		installer.installHook(settings);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const preToolUse = (settings as any).hooks.PreToolUse;
		expect(preToolUse).toHaveLength(2);
		const writeBlock = preToolUse.find((b: { matcher: string }) => b.matcher === 'Write');
		expect(writeBlock).toBeDefined();
		expect(writeBlock.hooks[0].command).toBe('echo write');
	});

	it('install extends an existing Bash matcher rather than creating a new one', () => {
		const settings: Record<string, unknown> = {
			hooks: {
				PreToolUse: [
					{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo other' }] },
				],
			},
		};
		installer.installHook(settings);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const preToolUse = (settings as any).hooks.PreToolUse;
		expect(preToolUse).toHaveLength(1);
		expect(preToolUse[0].hooks).toHaveLength(2);
		expect(preToolUse[0].hooks[0].command).toBe('echo other');
		expect(preToolUse[0].hooks[1].command).toContain('cmGuardHook.js');
	});

	it('uninstall removes our entry and leaves others untouched', () => {
		const settings: Record<string, unknown> = {};
		installer.installHook(settings);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(settings as any).hooks.PreToolUse[0].hooks.unshift({ type: 'command', command: 'echo other' });
		const changed = installer.uninstallHook(settings);
		expect(changed).toBe(true);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const preToolUse = (settings as any).hooks?.PreToolUse;
		expect(preToolUse).toHaveLength(1);
		expect(preToolUse[0].hooks).toHaveLength(1);
		expect(preToolUse[0].hooks[0].command).toBe('echo other');
	});

	it('uninstall when nothing is installed is a no-op', () => {
		const settings: Record<string, unknown> = {};
		const changed = installer.uninstallHook(settings);
		expect(changed).toBe(false);
	});

	it('uninstall drops empty matcher blocks and the PreToolUse array entirely', () => {
		const settings: Record<string, unknown> = {};
		installer.installHook(settings);
		installer.uninstallHook(settings);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect((settings as any).hooks).toBeUndefined();
	});

	it('end-to-end via filesystem: install then uninstall', () => {
		writeSettings({});
		// Manually drive the same shape installHook produces, then read back.
		const settings = readSettings();
		installer.installHook(settings);
		writeSettings(settings);
		const written = readSettings();
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect((written as any).hooks.PreToolUse[0].matcher).toBe('Bash');

		const settings2 = readSettings();
		installer.uninstallHook(settings2);
		writeSettings(settings2);
		const final = readSettings();
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		expect((final as any).hooks).toBeUndefined();
	});
});
