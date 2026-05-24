import * as vscode from 'vscode';
import { PLASTIC_URI_SCHEME } from '../constants';
import { buildPlasticUri, parsePlasticUri } from '../util/uri';
import { fetchFileContent } from '../core/workspace';
import { logError } from '../util/logger';
import { normalizePath } from '../util/path';
import { LruCache } from '../util/cache';
import type { NormalizedChange } from '../core/types';
import { DIFF_CHANGE_TYPES } from '../core/safety';

/**
 * QuickDiffProvider for Plastic SCM — supplies the original file URI for inline diffs.
 *
 * Maintains a path→change map updated by the SCM provider after each poll.
 * Only returns original-resource URIs for change types that have a base revision
 * (changed, checkedOut, replaced, moved, copied).
 */
export class PlasticQuickDiffProvider implements vscode.QuickDiffProvider {
	private changeMap = new Map<string, NormalizedChange>();
	private workspaceRootPath = '';

	constructor(private readonly workspaceGuid: string) {}

	updateChanges(changes: NormalizedChange[], workspaceRoot: string): void {
		this.workspaceRootPath = workspaceRoot;
		this.changeMap.clear();
		for (const change of changes) {
			this.changeMap.set(change.path, change);
		}
	}

	provideOriginalResource(uri: vscode.Uri): vscode.Uri | undefined {
		const uriPath = normalizePath(uri.fsPath);
		const rootPath = normalizePath(this.workspaceRootPath);
		let relativePath = uriPath;
		if (rootPath && uriPath.startsWith(rootPath)) {
			relativePath = uriPath.substring(rootPath.length);
			if (relativePath.startsWith('/')) {
				relativePath = relativePath.substring(1);
			}
		}

		const change = this.changeMap.get(relativePath);
		if (!change || !DIFF_CHANGE_TYPES.has(change.changeType)) {
			return undefined;
		}

		return buildBaseRevisionUri(this.workspaceGuid, change);
	}
}

/**
 * Build the plastic: URI for the base-revision side of a diffable change.
 * Shared by the QuickDiffProvider, the SCM resource-state factory, and the
 * background prewarmer so they all hit the same cache key in
 * `PlasticContentProvider`.
 */
export function buildBaseRevisionUri(workspaceGuid: string, change: NormalizedChange): vscode.Uri {
	// For moved files, fetch base content from the OLD path (sourcePath).
	const basePath = change.sourcePath ?? change.path;
	const revSpec = change.revisionGuid ?? `serverpath:/${basePath}`;
	return buildPlasticUri(workspaceGuid, revSpec, basePath);
}

/**
 * TextDocumentContentProvider for the plastic: URI scheme.
 * Fetches file content from the Plastic SCM server for diff views.
 * Caches results keyed by revSpec — revision content is immutable.
 */
export class PlasticContentProvider implements vscode.TextDocumentContentProvider {
	private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
	public readonly onDidChange = this.onDidChangeEmitter.event;
	private readonly cache = new LruCache<string, string>(50);

	async provideTextDocumentContent(uri: vscode.Uri): Promise<string | undefined> {
		return this.fetchAndCache(uri);
	}

	/**
	 * Fire-and-forget cache warm for a plastic: URI. Used by the background
	 * diff prewarmer so the user's first click on a changed file hits the
	 * LRU instead of paying the round-trip to fetch base-revision bytes.
	 *
	 * The returned promise resolves with the fetched text (or undefined on
	 * a malformed URI) — callers may await it for sequencing but typically
	 * fire and forget; errors are swallowed inside `fetchAndCache` so this
	 * never rejects.
	 */
	async prewarm(uri: vscode.Uri): Promise<string | undefined> {
		return this.fetchAndCache(uri);
	}

	/** True if the URI's revision is already cached. Lets callers skip enqueuing repeat work. */
	isCached(uri: vscode.Uri): boolean {
		const parsed = parsePlasticUri(uri);
		if (!parsed) return false;
		return this.cache.has(parsed.revisionGuid);
	}

	private async fetchAndCache(uri: vscode.Uri): Promise<string | undefined> {
		const parsed = parsePlasticUri(uri);
		if (!parsed) return undefined;

		const cacheKey = parsed.revisionGuid;
		const cached = this.cache.get(cacheKey);
		if (cached !== undefined) return cached;

		try {
			const content = await fetchFileContent(parsed.revisionGuid);
			const text = content ? new TextDecoder('utf-8').decode(content) : '';
			this.cache.set(cacheKey, text);
			return text;
		} catch (err) {
			logError(`Failed to fetch content for ${uri.toString()}`, err);
			return '';
		}
	}

	dispose(): void {
		this.onDidChangeEmitter.dispose();
		this.cache.clear();
	}
}
