#!/usr/bin/env node
/**
 * Idempotent installer for the BetterSCM Claude Code PreToolUse Bash hook.
 *
 * Usage:
 *   node scripts/install-hook.js                       Install to ~/.claude/settings.json (per-user)
 *   node scripts/install-hook.js --project <path>      Install to <path>/.claude/settings.json
 *   node scripts/install-hook.js --uninstall           Remove from per-user settings
 *   node scripts/install-hook.js --uninstall --project <path>
 *
 * The hook entry has the shape:
 *
 *   {
 *     "matcher": "Bash",
 *     "hooks": [
 *       { "type": "command", "command": "node /abs/path/scripts/cmGuardHook.js" }
 *     ]
 *   }
 *
 * (Claude Code 1.x PreToolUse schema: `matcher` is the tool name, `hooks` is
 * an array of command runners. See https://docs.anthropic.com/en/docs/claude-code/hooks.)
 *
 * Idempotence guarantees:
 *   - Running install twice produces the same settings file (no duplicate matchers).
 *   - Running uninstall when not installed is a no-op (exit 0).
 *   - Existing user hooks unrelated to this one are preserved unchanged.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOOK_SCRIPT_PATH = path.resolve(__dirname, 'cmGuardHook.js');
const HOOK_MARKER = 'cmGuardHook.js';   // substring we use to detect "our" hook entry

function parseArgs(argv) {
	const opts = { project: null, uninstall: false, help: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--project') {
			opts.project = path.resolve(argv[++i] ?? '');
		} else if (arg === '--uninstall' || arg === '-u') {
			opts.uninstall = true;
		} else if (arg === '--help' || arg === '-h') {
			opts.help = true;
		}
	}
	return opts;
}

function printHelp() {
	process.stdout.write(`Install / uninstall the BetterSCM cmGuardHook for Claude Code.

Usage:
  node scripts/install-hook.js                    Install to ~/.claude/settings.json
  node scripts/install-hook.js --project <path>   Install to <path>/.claude/settings.json
  node scripts/install-hook.js --uninstall        Remove from per-user settings
  node scripts/install-hook.js --uninstall --project <path>
                                                  Remove from per-project settings
  node scripts/install-hook.js --help             Show this message

The hook intercepts Bash tool calls that would shell out to cm / cm.exe and
blocks ones that would stall the session by opening a GUI window or breaking
downstream parsers. See README.md for details.
`);
}

function resolveSettingsPath(opts) {
	if (opts.project) {
		return path.join(opts.project, '.claude', 'settings.json');
	}
	return path.join(os.homedir(), '.claude', 'settings.json');
}

function readSettings(settingsPath) {
	if (!fs.existsSync(settingsPath)) {
		return {};
	}
	const raw = fs.readFileSync(settingsPath, 'utf8');
	if (!raw.trim()) return {};
	try {
		return JSON.parse(raw);
	} catch (err) {
		throw new Error(
			`Failed to parse ${settingsPath} as JSON: ${err.message}. ` +
			`If the file has // comments, please remove them manually and re-run, ` +
			`or edit the file by hand to add:\n` +
			`  "hooks": { "PreToolUse": [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "node ${HOOK_SCRIPT_PATH}" } ] } ] }`
		);
	}
}

function writeSettings(settingsPath, settings) {
	const dir = path.dirname(settingsPath);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	const serialised = JSON.stringify(settings, null, 2) + '\n';
	fs.writeFileSync(settingsPath, serialised);
}

/**
 * Inject the cmGuard hook into a PreToolUse matcher block. Idempotent.
 * Mutates `settings` in place and returns true when something changed.
 */
function installHook(settings) {
	const hookCommand = `node ${HOOK_SCRIPT_PATH}`;

	settings.hooks = settings.hooks ?? {};
	settings.hooks.PreToolUse = settings.hooks.PreToolUse ?? [];

	// Look for an existing matcher block for Bash that already references our hook.
	for (const matcherBlock of settings.hooks.PreToolUse) {
		if (matcherBlock?.matcher !== 'Bash') continue;
		const hookList = matcherBlock.hooks ?? [];
		for (const hookEntry of hookList) {
			const cmd = hookEntry?.command ?? '';
			if (typeof cmd === 'string' && cmd.includes(HOOK_MARKER)) {
				// Already installed. Refresh the absolute path in case the repo moved.
				if (cmd !== hookCommand) {
					hookEntry.command = hookCommand;
					return true;
				}
				return false;
			}
		}
	}

	// Look for a Bash matcher we can extend, otherwise create one.
	let bashBlock = settings.hooks.PreToolUse.find((b) => b?.matcher === 'Bash');
	if (!bashBlock) {
		bashBlock = { matcher: 'Bash', hooks: [] };
		settings.hooks.PreToolUse.push(bashBlock);
	}
	bashBlock.hooks = bashBlock.hooks ?? [];
	bashBlock.hooks.push({ type: 'command', command: hookCommand });
	return true;
}

/**
 * Remove every hook entry that references `cmGuardHook.js`. Idempotent.
 * Mutates `settings` in place and returns true when something changed.
 */
function uninstallHook(settings) {
	if (!settings?.hooks?.PreToolUse) return false;
	let changed = false;
	for (const matcherBlock of settings.hooks.PreToolUse) {
		if (!Array.isArray(matcherBlock?.hooks)) continue;
		const before = matcherBlock.hooks.length;
		matcherBlock.hooks = matcherBlock.hooks.filter((h) => {
			const cmd = h?.command ?? '';
			return !(typeof cmd === 'string' && cmd.includes(HOOK_MARKER));
		});
		if (matcherBlock.hooks.length !== before) changed = true;
	}
	// Drop matcher blocks that ended up empty.
	const beforeBlocks = settings.hooks.PreToolUse.length;
	settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter(
		(b) => Array.isArray(b?.hooks) && b.hooks.length > 0,
	);
	if (settings.hooks.PreToolUse.length !== beforeBlocks) changed = true;
	// And drop the PreToolUse array itself if it ended up empty.
	if (settings.hooks.PreToolUse.length === 0) {
		delete settings.hooks.PreToolUse;
		if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
		changed = true;
	}
	return changed;
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.help) {
		printHelp();
		process.exit(0);
	}

	const settingsPath = resolveSettingsPath(opts);
	const settings = readSettings(settingsPath);

	let changed = false;
	if (opts.uninstall) {
		changed = uninstallHook(settings);
		if (changed) {
			writeSettings(settingsPath, settings);
			process.stdout.write(`Removed cmGuardHook from ${settingsPath}\n`);
		} else {
			process.stdout.write(`cmGuardHook not present in ${settingsPath} (no-op)\n`);
		}
	} else {
		changed = installHook(settings);
		writeSettings(settingsPath, settings);
		if (changed) {
			process.stdout.write(`Installed cmGuardHook to ${settingsPath}\n`);
			process.stdout.write(`Hook command: node ${HOOK_SCRIPT_PATH}\n`);
		} else {
			process.stdout.write(`cmGuardHook already installed at ${settingsPath} (no-op)\n`);
		}
	}

	process.exit(0);
}

module.exports = {
	installHook,
	uninstallHook,
	parseArgs,
	resolveSettingsPath,
	HOOK_MARKER,
	HOOK_SCRIPT_PATH,
};

if (require.main === module) {
	try {
		main();
	} catch (err) {
		process.stderr.write(`install-hook error: ${err.message}\n`);
		process.exit(1);
	}
}
