import * as vscode from 'vscode';
import {
	SCM_PROVIDER_ID,
	SCM_PROVIDER_LABEL,
	RESOURCE_GROUP_STAGED,
	RESOURCE_GROUP_STAGED_LABEL,
	RESOURCE_GROUP_CHANGES,
	RESOURCE_GROUP_CHANGES_LABEL,
	COMMANDS,
	PLASTIC_URI_SCHEME,
} from '../constants';
import { MementoStagingStore } from './mementoStagingStore';
import { PlasticService } from '../core/service';
import { getBackend } from '../core/backend';
import { PlasticQuickDiffProvider, PlasticContentProvider, buildBaseRevisionUri } from './quickDiffProvider';
import { DiffPrewarmer } from './diffPrewarmer';
import { shouldPrewarm } from './prewarmSizeGuard';
import { createResourceState } from './resourceStateFactory';
import { fetchWorkspaceStatus, getCurrentBranch } from '../core/workspace';
import { getWorkspaceGuid } from '../api/client';
import { getConfig } from '../util/config';
import { AdaptivePoller } from '../util/polling';
import { log, logError, getLogger } from '../util/logger';
import { DisposableStore } from '../util/disposable';
import { AuthExpiredError, isPlasticApiError } from '../api/errors';
import { isCommittableChange } from '../core/safety';
import type { NormalizedChange } from '../core/types';
import type { PlasticContext } from '../core/context';

/**
 * Main SCM provider for Plastic SCM.
 * Owns the SourceControl instance, resource groups, staging, and polling.
 */
export class PlasticScmProvider implements vscode.Disposable {
	private readonly disposables = new DisposableStore();
	private readonly sourceControl: vscode.SourceControl;
	private readonly stagedGroup: vscode.SourceControlResourceGroup;
	private readonly changesGroup: vscode.SourceControlResourceGroup;
	private readonly stagingStore: MementoStagingStore;
	private readonly service: PlasticService;
	private readonly poller: AdaptivePoller;
	private readonly contentProvider: PlasticContentProvider;
	private readonly quickDiffProvider: PlasticQuickDiffProvider;
	private readonly diffPrewarmer: DiffPrewarmer;
	private readonly workspaceGuid: string;
	/** Live-updated copy of `bpscm.cache.prewarm.maxFileBytes`. Captured by the warm closure so size-cap changes take effect on the next poll without reload. */
	private prewarmMaxBytes: number;

	private currentChanges: NormalizedChange[] = [];
	private workspaceRoot: vscode.Uri;
	private errorPromptShown = false;
	private consecutiveErrors = 0;
	private _polling: Promise<void> | null = null;
	private currentBranch: string | undefined;

	private readonly onDidChangeStatusEmitter = new vscode.EventEmitter<void>();
	public readonly onDidChangeStatus = this.onDidChangeStatusEmitter.event;

	private readonly onDidChangeBranchEmitter = new vscode.EventEmitter<string>();
	public readonly onDidChangeBranch = this.onDidChangeBranchEmitter.event;

	constructor(
		workspaceRoot: vscode.Uri,
		memento: vscode.Memento,
		private readonly ctx?: PlasticContext,
	) {
		this.workspaceRoot = workspaceRoot;

		// Create SCM provider
		this.sourceControl = this.disposables.add(
			vscode.scm.createSourceControl(SCM_PROVIDER_ID, SCM_PROVIDER_LABEL, workspaceRoot),
		);
		this.sourceControl.inputBox.placeholder = 'Check-in message';
		this.sourceControl.acceptInputCommand = {
			command: COMMANDS.checkin,
			title: 'Check In Staged',
		};
		this.workspaceGuid = getWorkspaceGuid();
		this.quickDiffProvider = new PlasticQuickDiffProvider(this.workspaceGuid);
		this.sourceControl.quickDiffProvider = this.quickDiffProvider;

		// Create resource groups
		this.stagedGroup = this.disposables.add(
			this.sourceControl.createResourceGroup(RESOURCE_GROUP_STAGED, RESOURCE_GROUP_STAGED_LABEL),
		);
		this.changesGroup = this.disposables.add(
			this.sourceControl.createResourceGroup(RESOURCE_GROUP_CHANGES, RESOURCE_GROUP_CHANGES_LABEL),
		);

		// Initialize staging store (replaces StagingManager)
		this.stagingStore = new MementoStagingStore(memento);
		this.disposables.add(
			this.stagingStore.onDidChange(() => this.updateResourceGroups()),
		);
		this.service = new PlasticService(getBackend(), this.stagingStore, workspaceRoot.fsPath, ctx);

		// Register content provider for plastic: URIs
		this.contentProvider = new PlasticContentProvider();
		this.disposables.add(
			vscode.workspace.registerTextDocumentContentProvider(PLASTIC_URI_SCHEME, this.contentProvider),
		);
		this.disposables.add(this.contentProvider);

		// Setup polling
		const config = getConfig();
		this.poller = this.disposables.add(
			new AdaptivePoller(() => this.pollStatus(), config.pollInterval),
		);

		// Background diff prewarmer (0.7.1) — populates contentProvider's cache
		// for every diffable change after each poll so the first click on a
		// file opens its diff editor without paying the cm round-trip. The
		// warm closure stat()s the workcopy first and skips files over the
		// configured size cap (default 1 MiB) so multi-MB Unity scene diffs
		// don't burn cache slots.
		this.prewarmMaxBytes = config.cachePrewarmMaxFileBytes;
		this.diffPrewarmer = new DiffPrewarmer(
			async (change) => {
				const ok = await shouldPrewarm({
					workspaceRoot: this.workspaceRoot.fsPath,
					relPath: change.path,
					maxBytes: this.prewarmMaxBytes,
				});
				if (!ok) return;
				return this.contentProvider.prewarm(buildBaseRevisionUri(this.workspaceGuid, change));
			},
			{
				enabled: config.cachePrewarmEnabled,
				concurrency: config.cachePrewarmConcurrency,
			},
		);
		this.disposables.add({ dispose: () => this.diffPrewarmer.dispose() });

		// React to setting toggles without requiring a window reload. Concurrency
		// changes still require a reload — the queue's worker pool is fixed at
		// construction. Document that in the package.json setting description.
		this.disposables.add(
			vscode.workspace.onDidChangeConfiguration(e => {
				if (!e.affectsConfiguration('bpscm.cache.prewarm')) return;
				const next = getConfig();
				this.diffPrewarmer.setEnabled(next.cachePrewarmEnabled);
				this.prewarmMaxBytes = next.cachePrewarmMaxFileBytes;
			}),
		);

		this.disposables.add(this.onDidChangeStatusEmitter);
		this.disposables.add(this.onDidChangeBranchEmitter);
	}

	/**
	 * Start polling for workspace status.
	 */
	start(): void {
		log('SCM provider started');
		this.poller.start();
		// Do an immediate poll
		this.pollStatus().catch(err => logError('Initial poll failed', err));
	}

	/**
	 * Get the shared PlasticService instance.
	 */
	getService(): PlasticService {
		return this.service;
	}

	/**
	 * Get the PlasticContext this provider was constructed with, if any.
	 * Returns undefined for legacy callers that haven't migrated yet — those
	 * still rely on the module-level cm globals via the backend's fallback path.
	 */
	getContext(): PlasticContext | undefined {
		return this.ctx;
	}

	/**
	 * Get all current changes (both staged and unstaged).
	 */
	getAllChanges(): NormalizedChange[] {
		return this.currentChanges;
	}

	/**
	 * Get the SourceControl input box value (commit message).
	 */
	getInputBoxValue(): string {
		return this.sourceControl.inputBox.value;
	}

	/**
	 * Clear the input box after a successful checkin.
	 */
	clearInputBox(): void {
		this.sourceControl.inputBox.value = '';
	}

	/**
	 * Get the count of pending changes.
	 */
	getPendingCount(): number {
		return this.currentChanges.length;
	}

	/**
	 * Get the count of staged changes.
	 */
	getStagedCount(): number {
		return this.currentChanges.filter(c => this.stagingStore.has(c.path)).length;
	}

	/**
	 * Get the current branch name (undefined until first successful poll).
	 */
	getCurrentBranchName(): string | undefined {
		return this.currentBranch;
	}

	/**
	 * Force a refresh of workspace status.
	 */
	async refresh(): Promise<void> {
		await this.pollStatus();
	}

	/** Pause status polling (e.g., during branch switch). */
	pausePolling(): void {
		this.poller.pause();
	}

	/** Resume status polling after a pause. */
	resumePolling(): void {
		this.poller.resume();
	}

	private async pollStatus(): Promise<void> {
		if (this._polling) return this._polling;
		this._polling = this._doPollStatus();
		try {
			await this._polling;
		} finally {
			this._polling = null;
		}
	}

	private async _doPollStatus(): Promise<void> {
		try {
			const config = getConfig();
			const result = await fetchWorkspaceStatus(config.showPrivateFiles);

			// Successful poll — reset error state
			this.consecutiveErrors = 0;
			if (this.errorPromptShown) {
				this.errorPromptShown = false;
				this.sourceControl.inputBox.placeholder = 'Check-in message';
			}

			const oldCount = this.currentChanges.length;
			this.currentChanges = result.changes.filter(c => isCommittableChange(c.changeType));

			// Update quick diff provider with latest changes
			this.quickDiffProvider.updateChanges(this.currentChanges, this.workspaceRoot.fsPath);

			// Prune stale staged paths (sync, using already-fetched currentChanges)
			const currentPaths = new Set(this.currentChanges.map(c => c.path));
			const stale = [...this.stagingStore.getAll()].filter(p => !currentPaths.has(p));
			if (stale.length > 0) this.stagingStore.remove(stale);

			// Update resource groups
			this.updateResourceGroups();

			// Background diff prewarm — fire-and-forget; failures are logged
			// inside the queue and never propagate. Runs after resource-group
			// updates so the queue and the UI agree on which files exist.
			this.diffPrewarmer.onStatusChanged(this.currentChanges);

			// Notify poller if changes detected
			if (this.currentChanges.length !== oldCount) {
				this.poller.notifyChange();
			}

			this.onDidChangeStatusEmitter.fire();

			// Poll branch
			try {
				const branch = await getCurrentBranch();
				if (branch !== undefined && branch !== this.currentBranch) {
					// Branch switch invalidates queued prewarm tasks — their
					// base revspecs now point at the wrong branch tip.
					this.diffPrewarmer.clear();
					this.currentBranch = branch;
					this.onDidChangeBranchEmitter.fire(branch);
				}
			} catch (branchErr) {
				logError('Branch poll failed (non-critical)', branchErr);
			}
		} catch (err) {
			this.consecutiveErrors++;
			logError('Status poll failed', err);

			if (this.errorPromptShown) return;
			this.errorPromptShown = true;

			if (err instanceof AuthExpiredError || isPlasticApiError(err) && err.statusCode === 401) {
				this.sourceControl.inputBox.placeholder =
					'Sign in to BetterPSCM to see changes';
				vscode.window.showWarningMessage(
					'BetterPSCM: Authentication required to fetch workspace changes.',
					'Sign In',
				).then(action => {
					if (action === 'Sign In') {
						vscode.commands.executeCommand(COMMANDS.login);
					}
				});
			} else {
				const errMsg = err instanceof Error ? err.message : String(err);
				this.sourceControl.inputBox.placeholder =
					'Unable to connect to Plastic SCM server';
				vscode.window.showErrorMessage(
					`Plastic SCM: Failed to connect — ${errMsg}`,
					'View Output',
				).then(action => {
					if (action === 'View Output') {
						getLogger().show?.();
					}
				});
			}
		}
	}

	private updateResourceGroups(): void {
		const staged: NormalizedChange[] = [];
		const unstaged: NormalizedChange[] = [];
		for (const c of this.currentChanges) {
			if (this.stagingStore.has(c.path)) {
				staged.push(c);
			} else {
				unstaged.push(c);
			}
		}

		this.stagedGroup.resourceStates = staged.map(c =>
			createResourceState(c, this.workspaceRoot),
		);
		this.changesGroup.resourceStates = unstaged.map(c =>
			createResourceState(c, this.workspaceRoot),
		);

		// Update count badge
		this.sourceControl.count = this.currentChanges.length;
	}

	dispose(): void {
		this.disposables.dispose();
	}
}
