import { Notice, type App, type Command, type EventRef, Platform, Plugin, TFile, TFolder, FileView, type ItemView, Modal, Setting, apiVersion, setIcon } from 'obsidian';
import { DEFAULT_SETTINGS, chooseDeviceId, type SyncSettings } from './settings.js';
import { createSecrets } from './secrets.js';
import { SyncSettingsTab, confirmForgetVaultBinding } from './settings-tab.js';
import * as pairGlue from './pair-glue.js';
import { probeCouchConnection } from './probe.js';
import { createRuntime, giveUpRestore } from './runtime.js';
import type { ScanApproval, ScanOutcome } from './startup-scan.js';
import { isReallyGone } from './startup-scan.js';
import { claimStateScope, deviceStoreOpens, indexedDbFileStore, loadDeviceKey, scrubOldState, type DeviceDbFactory, type FileStore } from './file-store.js';
import { defaultTransport, type Transport } from './transport.js';
import { CouchClient } from './couch.js';
import { isRecord } from './is-record.js';
import { settleRename, syncDeviceName } from './device-name.js';
import { clearStatusChannel, createStatusChannel, type ChannelInput, type StatusChannel } from './status-channel.js';
import { obsidianVaultIO, vaultFile } from './obsidian-io.js';
import { b32, fromB32, fromB64u } from '../../packages/sync-format/src/encoding.js';
import { ChangeQueue, pendingEvents } from './watcher.js';
import type { PullResult } from './pull.js';
import type { PushResult } from './push.js';
import { COPIED_NOTICE, REKEY_NOTICE, REPAIR_NOTICE, REVOKED_NOTICE, UNLISTED_OWN_WRITE_NOTICE, noticeFor, toastDue, type MessageRow } from './notices.js';
import { conflictCopiesOf, createStatusStore, emptyStatus, deriveState, isChecking, keptAfterPull, keptChanged, loadKept, saveKept, PULL_SYNCING_MS, pullBrakeHold, type BrakeHold, type KeptEntry, type StatusSnapshot } from './status.js';
import { drawChip, drawRibbon, statusView, type StatusNode } from './status-chip.js';
import { findUnlisted } from './unlisted.js';
import { panelKey, renderPanel, type PanelButton, type PanelNode } from './sync-panel.js';
import { brakeModel, watchBrake } from './brake-dialog.js';
import { obsidianDeviceLocal, obsidianAppId } from './device-store.js';
import { guardedSave, loadDeviceSession, mayScrub, mayStartSync, refreshDeviceMarker, saveDeviceState, type DeviceSession } from './device-session.js';
import { startPairing, rebuildPairLink, redactPairingError } from './pair-ui.js';
import { obsidianApi } from './obsidian-api.js';
import { runNetSelfTest } from './net-selftest.js';
import { createLogger, obsidianLogIO, type Logger } from './log.js';
import { loggingTransport } from './log-transport.js';
import { createChangePoller, type WakeOutcome } from './poller.js';

/** The Sync panel. Subscribes to the status store while open; Obsidian supplies the close button and Escape. */
/** The approval a dialog button sends: each held path with the content hash the dialog drew. */
function approvalOf(brake: BrakeHold): ScanApproval {
  const hashes = brake.hashes ?? {};
  const hashed = (paths: string[]) => new Map(paths.filter(path => Object.hasOwn(hashes, path)).map(path => [path, hashes[path]!] as const));
  return { deleted: new Set(brake.paths.deleted), edited: hashed(brake.paths.edited), added: hashed(brake.paths.added) };
}

class SyncPanelModal extends Modal {
  private unsubscribe: (() => void) | undefined;
  constructor(app: App, private readonly plugin: SlatioSyncPlugin) { super(app); }

  onOpen(): void {
    if (Platform.isPhone) this.modalEl.addClass('slatio-sheet');
    this.contentEl.addClass('slatio-panel');
    const icon = (parent: PanelNode, name: string) => setIcon(parent as unknown as HTMLElement, name);
    let last = '';
    const draw = (snapshot: StatusSnapshot) => {
      const now = Date.now();
      const key = panelKey(snapshot, now);
      if (key === last) return;
      last = key;
      // Each status publish redraws; keep keyboard focus on the same button across the rebuild.
      const focused = this.contentEl.querySelector<HTMLElement>('button[data-action]:focus');
      const action = focused?.getAttribute('data-action');
      const path = focused?.getAttribute('data-path') ?? null;
      renderPanel(this.contentEl, snapshot, now, button => void this.act(button), icon);
      if (!focused) return;
      const same = [...this.contentEl.querySelectorAll<HTMLElement>('button[data-action]')].find(el => el.getAttribute('data-action') === action && el.getAttribute('data-path') === path);
      same?.focus();
    };
    this.unsubscribe = this.plugin.status.subscribe(draw);
    draw(this.plugin.status.get());
  }

  onClose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.contentEl.empty();
  }

  private async act(button: PanelButton): Promise<void> {
    switch (button.action) {
      case 'review': this.plugin.openBrake(); return;
      case 'openCopy': {
        const file = vaultFile(this.app, button.path ?? '');
        if (file instanceof TFile) {
          this.close();
          await this.app.workspace.getLeaf(true).openFile(file);
        } else await this.plugin.forgetKept(button.path ?? '');
        return;
      }
      case 'dismissKept': void this.plugin.dismissKept(); return;
      case 'dismissMessage': void this.plugin.dismissMessage(button.id ?? ''); return;
      case 'openSettings': {
        this.close();
        const setting = (this.app as unknown as { setting?: { open?: () => void; openTabById?: (id: string) => void } }).setting;
        setting?.open?.();
        setting?.openTabById?.(this.plugin.manifest.id);
        return;
      }
      case 'syncNow': void this.plugin.syncNow(); return;
      case 'pair': this.close(); this.plugin.openPairing(); return;
    }
  }
}

export default class SlatioSyncPlugin extends Plugin {
  settings: SyncSettings = { ...DEFAULT_SETTINGS };
  log!: Logger;
  secrets = createSecrets(this.app.secretStorage, () => this.settings.vaultId);
  deviceLocal = obsidianDeviceLocal(this.app);
  /** Device state (trust floor, sync state, records, pending, bases) lives here, never in the vault folder. */
  deviceDb: DeviceDbFactory = window.indexedDB;
  /** Set once at load. False keeps sync off for the whole session: saves and pairing cannot reopen it. */
  stateReady = true;
  /** Armed by the recovery action; consumed by the next pairing. */
  replaceKeys = { armed: false, vaultId: '' };
  folderVaultId = '';
  session: DeviceSession = { owned: false, paired: false, source: 'legacy', storedDeviceId: '', localMarker: '', claimed: false };
  private lastPull: PullResult = { status: 'ok', written: 0, trashed: 0, pendingDeletes: [], localChanged: [], skippedLarge: 0, retry: [], damaged: [], collisions: [] };
  private intervalId: number | undefined;
  private poller?: ReturnType<typeof createChangePoller>;
  private alarmNoticed = false;
  private runtime?: ReturnType<typeof createRuntime>;
  private statusChannel?: StatusChannel | undefined;
  private queue?: ChangeQueue<PushResult>;
  stopped = false;
  /** Aborted at unload: ends a pairing in progress and keeps `stopped` set. */
  unloading = new AbortController();
  private drained: Promise<unknown> = Promise.resolve();
  private pairingTurn = 0;
  private skippedLargePushes = 0;
  private startupScanDone = false;
  private unlistedRun: Promise<void> | undefined;
  /** When the last unlisted check started; 0 until the startup scan of this session is done. */
  private unlistedAt = 0;
  private vaultEventRefs: EventRef[] = [];
  pairingHost = '';
  lastPairingBase = '';
  // Device name sync (device-name.ts): one run at a time, and the newer name is checked at most every 5 minutes.
  private renameChain: Promise<void> = Promise.resolve();
  private nameCheckedAt = 0;
  lastPairingError = '';
  lastSyncError = '';
  /** Panel data: the store is what the status chip, ribbon and panel read. */
  status = createStatusStore(emptyStatus());
  private firstPullDone = false;
  private copied = false;
  private settingsValid = true;
  kept: KeptEntry[] = [];
  private scanBrake: BrakeHold | null = null;
  private pullBrake: BrakeHold | null = null;
  private scanNotices: string[] = [];
  private sendInFlight = false;
  private brakeModal: Modal | null = null;
  private sendNote: string | null = null;
  private lastTransient = false;
  private lastPullAt: number | null = null;
  private lastPushAt: number | null = null;
  private pullStartedAt: number | null = null;
  private pushing = false;
  private syncingNow = false;
  private toastAt = new Map<string, number>();
  private statusChannelMessages: MessageRow[] = [];
  private ownWriteWarning: MessageRow | null = null;

  async onload(): Promise<void> {
    const data = await this.loadData() as Record<string, unknown> | null;
    const loaded = await loadDeviceSession(data, this.deviceLocal, settings => pairGlue.isPaired(settings, createSecrets(this.app.secretStorage, () => settings.vaultId)));
    this.settings = loaded.settings;
    this.session = loaded.session;
    this.pairingHost = loaded.pairingHost;
    this.folderVaultId = loaded.folderVaultId;
    this.stopped = loaded.stopped;
    // Without device storage sync stays off. The vault folder is never used for state instead.
    const appId = obsidianAppId(this.app);
    // Only an install paired before this load may take the unscoped state of 0.0.80 and earlier. A failed move retries next load.
    this.stateReady = appId !== '' && await deviceStoreOpens(this.deviceDb)
      && (!loaded.session.paired || await claimStateScope(appId, this.settings.ovid, this.deviceDb, path => isReallyGone(obsidianVaultIO(this.app), path)).then(() => true, () => false));
    if (!this.stateReady) { this.stopped = true; this.notify('Slatio Sync: device storage is unavailable, so sync is off on this device.'); }
    this.kept = await loadKept(this.stateFiles());
    this.copied = loaded.notice === COPIED_NOTICE || loaded.notice === REPAIR_NOTICE;
    this.publish();
    this.log = createLogger({ io: obsidianLogIO(this.app), dir: `${this.pluginDir()}/logs`, level: this.settings.logLevel ?? 'info', header: { version: this.manifest.version, platform: Platform.isIosApp ? 'ios' : Platform.isMacOS ? 'macos' : 'other', obsidian: apiVersion } });
    this.log.info('plugin.load');
    if (loaded.notice) this.notify(loaded.notice);
    if (loaded.session.paired) await refreshDeviceMarker(this.session, data, saved => this.saveData(saved));
    await this.scrubOldFolderState();
    const addCommand = this.addCommand.bind(this);
    this.addCommand = (command: Command) => {
      const run: (() => unknown) | undefined = command.callback;
      if (!run) return addCommand(command);
      return addCommand({ ...command, callback: () => { this.log.info('cmd.run', { id: command.id }); return run(); } });
    };
    this.addSettingTab(new SyncSettingsTab(this.app, this));
    this.mountStatus();
    this.registerObsidianProtocolHandler('slatio-sync', params => {
      this.log.info('protocol.open', { paramKeys: Object.keys(params) });
      try {
        const rebuilt = rebuildPairLink(params);
        if (!rebuilt.ok) { this.lastPairingError = `Invalid pairing link: ${rebuilt.reason}`; this.log.error('pair.error', { error: this.lastPairingError }); this.notify(this.lastPairingError); return; }
        const link = rebuilt.link;
        void startPairing(this, link, obsidianApi).catch(error => { this.lastPairingError = redactPairingError(`Pairing failed: ${error instanceof Error ? error.message : String(error)}`, link); this.log.error('pair.error', { error: this.lastPairingError }); this.notify(this.lastPairingError); });
      } catch (error) {
        this.lastPairingError = redactPairingError(`Pairing failed: ${error instanceof Error ? error.message : String(error)}`); this.log.error('pair.error', { error: this.lastPairingError });
        this.notify(this.lastPairingError);
      }
    });
    this.addCommand({ id: 'pair-with-slatio', name: 'Pair with Slatio', callback: () => this.openPairing() });
    this.addCommand({
      id: 'show-connection-settings-status',
      name: 'Show connection settings status',
      callback: () => this.notify(this.settings.couchUrl && this.settings.dbName ? 'Connection settings are set.' : 'Connection settings are incomplete.'),
    });
    this.addCommand({ id: 'show-last-pairing-error', name: 'Show last pairing error', callback: () => this.notify(this.lastPairingError || 'No pairing error recorded') });
    this.addCommand({ id: 'show-last-sync-error', name: 'Show last sync error', callback: () => this.notify(this.lastSyncError || 'No sync error recorded') });
    this.addCommand({ id: 'rescan-vault', name: 'Rescan vault now', callback: () => void this.runScan(true) });
    this.addCommand({ id: 'forget-vault-binding', name: 'Forget vault binding', callback: () => {
      if (pairGlue.isPaired(this.settings, this.secrets)) this.notify('Remove the pairing first.');
      else confirmForgetVaultBinding(this);
    } });
    this.addCommand({ id: 'network-self-test', name: 'Network self-test', callback: () => {
      void (async () => {
        try {
          if (!this.lastPairingBase) { this.notify('Press Pair with a link once first'); return; }
          const lines = await runNetSelfTest({ requestUrl: obsidianApi.requestUrl, fetchFn: window.fetch.bind(window), baseUrl: this.lastPairingBase, now: Date.now, platform: `${Platform.isIosApp ? 'ios' : Platform.isAndroidApp ? 'android' : Platform.isMacOS ? 'macos' : 'other'}, Obsidian ${apiVersion}` });
          await this.app.vault.adapter.write(`${this.pluginDir()}/net-selftest.txt`, lines.join('\n'));
          this.notify('Network self-test done: see net-selftest.txt in the plugin folder');
        } catch (error) { this.notify(`Network self-test failed: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown error'}`); }
      })();
    } });
    this.addCommand({
      id: 'probe-couchdb-connection',
      name: 'Probe CouchDB connection',
      callback: () => { void probeCouchConnection(this, obsidianApi.requestUrl); },
    });
    this.addCommand({
      id: 'sync-now',
      name: 'Sync now',
      callback: () => { void this.syncNow(); },
    });
    this.addCommand({
      id: 'show-sync-status',
      name: 'Open sync panel',
      callback: () => this.openPanel(),
    });
    this.app.workspace.onLayoutReady(() => this.startSync());
    // Mobile suspends the long-poll in the background; it restarts when the app is visible again.
    if (Platform.isMobile) this.registerDomEvent(activeDocument, 'visibilitychange', () => this.onVisibilityChange());
  }

  private onVisibilityChange(): void {
    if (activeDocument.hidden) { this.poller?.stop(); return; }
    if (this.intervalId === undefined || this.stopped || !this.runtime?.ready().ok) return;
    void this.runPull();
    this.poller?.start();
  }

  /** The device store for this vault. Keyed by app id and ovid: neither another vault nor a copied folder reads it. */
  stateFiles(): FileStore { return indexedDbFileStore(obsidianAppId(this.app), this.settings.ovid, this.deviceDb); }
  // Through the runtime's serial queue when one runs; the direct remove only when there is none.
  giveUpPendingRestore(): Promise<void> { return this.runtime ? this.runtime.giveUp() : giveUpRestore(this.stateFiles()); }

  // The text only at debug level: a notice can name a note, and the log lives in the vault folder.
  notify(text: string): void { this.log?.info('ui.notice', {}); this.log?.debug('ui.notice.text', { text }); new Notice(text); }

  /** Toasts once per cause every ten minutes. */
  private toast(cause: string, text: string, action?: { label: string; kind: 'pair' | 'open-panel' }): void {
    if (!toastDue(this.toastAt, cause, Date.now())) return;
    if (!action) { this.notify(text); return; }
    const notice = new Notice(text, 0);
    const button = notice.messageEl.createEl('button', { text: action.label, cls: 'slatio-btn' });
    button.addEventListener('click', () => {
      notice.hide();
      if (action.kind === 'pair') this.openPairing();
      else this.openPanel();
    });
  }

  /** Desktop status-bar chip and ribbon icon on every platform. Both open the panel and redraw on each state change. */
  private mountStatus(): void {
    const ribbon = this.addRibbonIcon('refresh-cw', 'Slatio Sync', () => this.openPanel());
    const chip = Platform.isMobile ? undefined : this.addStatusBarItem();
    if (chip) {
      chip.setAttr('role', 'button');
      chip.setAttr('tabindex', '0');
      this.registerDomEvent(chip, 'click', () => this.openPanel());
      this.registerDomEvent(chip, 'keydown', (event: KeyboardEvent) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        this.openPanel();
      });
    }
    const icon = (parent: StatusNode, name: string) => setIcon(parent as HTMLElement, name);
    const viewOf = (snapshot: StatusSnapshot) => statusView(snapshot.state, isChecking(snapshot), snapshot);
    const buttons = new Map<ItemView, HTMLElement>();
    const drawButton = (button: HTMLElement, snapshot: StatusSnapshot) => {
      drawChip(button, viewOf(snapshot), icon);
    };
    // Phones and tablets have no status bar: a button in the header of each open file view.
    const syncButtons = () => {
      const open = new Set<ItemView>();
      this.app.workspace.iterateRootLeaves(leaf => { if (leaf.view instanceof FileView) open.add(leaf.view); });
      for (const [view, button] of buttons) if (!open.has(view)) { button.remove(); buttons.delete(view); }
      for (const view of open) {
        if (buttons.has(view)) continue;
        const button = view.addAction('refresh-cw', 'Slatio Sync', () => this.openPanel());
        button.addClass('slatio-action');
        button.setAttr('role', 'button');
        button.setAttr('tabindex', '0');
        button.addEventListener('keydown', (event: KeyboardEvent) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          this.openPanel();
        });
        buttons.set(view, button);
        drawButton(button, this.status.get());
      }
    };
    const draw = (snapshot: StatusSnapshot) => {
      const view = viewOf(snapshot);
      if (chip) drawChip(chip, view, icon);
      drawRibbon(ribbon, view);
      for (const button of buttons.values()) drawButton(button, snapshot);
    };
    if (Platform.isMobile) {
      this.registerEvent(this.app.workspace.on('layout-change', syncButtons));
      this.registerEvent(this.app.workspace.on('active-leaf-change', syncButtons));
      this.register(() => { for (const button of buttons.values()) button.remove(); buttons.clear(); });
      syncButtons();
    }
    draw(this.status.get());
    this.register(this.status.subscribe(draw));
    this.applyStatusLocation = () => {
      const where = chip ? this.settings.statusLocation : 'ribbon';
      (ribbon).toggle?.(where !== 'statusbar');
      (chip)?.toggle?.(where !== 'ribbon');
    };
    this.applyStatusLocation();
  }

  /** Set by mountStatus; the settings tab calls it after the location changes. */
  applyStatusLocation: () => void = () => undefined;

  openPanel(): void { new SyncPanelModal(this.app, this).open(); }

  /** Pair with Slatio: the pasted-link modal, used by the command and the panel's Pair button. */
  openPairing(): void {
    const modal = new Modal(this.app);
    modal.titleEl.setText('Pair with Slatio');
    if (Platform.isPhone) modal.modalEl.addClass('slatio-sheet');
    modal.contentEl.createEl('p', { text: 'Paste a pairing link from Slatio. Opening the link on this device starts here by itself.', cls: 'slatio-muted' });
    let link = '';
    new Setting(modal.contentEl).setName('Pairing link').addText(text => text.setPlaceholder('obsidian://slatio-sync?...').onChange(value => { link = value; }));
    new Setting(modal.contentEl).addButton(button => button.setButtonText('Pair').setCta().onClick(() => { modal.close(); void startPairing(this, link, obsidianApi).catch(error => { this.lastPairingError = redactPairingError(`Pairing failed: ${error instanceof Error ? error.message : String(error)}`, link); this.log.error('pair.error', { error: this.lastPairingError }); this.notify(this.lastPairingError); }); }));
    modal.open();
  }

  /** The panel's Review button: the large-change dialog. Nothing to show for a pull brake or an empty one. */
  openBrake(): void {
    if (!brakeModel(this.status.get().brake)) return;
    const modal = new Modal(this.app);
    if (Platform.isPhone) modal.modalEl.addClass('slatio-sheet');
    modal.contentEl.addClass('slatio-panel');
    modal.open();
    this.brakeModal = modal;
    const stop = watchBrake(this.status, modal.contentEl, () => modal.close(), brake => void (brake.source === 'pull' ? this.applyPullBrake(brake) : this.sendBrake(brake)), brake => void this.restoreBrake(brake));
    modal.onClose = () => { stop(); if (this.brakeModal === modal) this.brakeModal = null; };
  }

  /** The dialog's Apply changes: one pull that lets through only the exact record revisions the dialog drew. The approval is bound to those revisions, so a retry after a failed Apply is allowed. */
  private async applyPullBrake(brake: BrakeHold): Promise<void> {
    if (this.sendInFlight || this.stopped || !this.runtime || brake.source !== 'pull' || !brake.keys) return;
    this.sendInFlight = true;
    try {
      const result = await this.runPull(new Set(brake.keys));
      if (!result || this.stopped) return;
      if (result.status === 'ok' || result.status === 'retry') this.notify(`Slatio Sync: applied ${brake.keys.length} changes.`);
      else if (result.status !== 'brake') this.notify(`Slatio Sync: apply did not run: ${result.status === 'transient' ? 'the server could not be reached' : 'a safety check stopped it'}. Nothing was changed.`);
    } finally { this.sendInFlight = false; }
  }

  /** The dialog's Send changes: one scan that approves exactly the paths and content hashes the dialog drew. The approval is bound to those hashes, so a retry after a failed Send is allowed. */
  private async sendBrake(brake: BrakeHold): Promise<void> {
    if (this.sendInFlight || brake.source !== 'scan' || brake.canSend !== true) return;
    this.sendInFlight = true;
    try {
      await this.runScan(false, { approved: approvalOf(brake), total: (brake.deleted ?? 0) + (brake.edited ?? 0) + (brake.added ?? 0) });
    } finally { this.sendInFlight = false; }
  }

  /** The dialog's Restore from Slatio: pull, move the held local versions to .trash, pull again. Shares the Send changes guard. */
  private async restoreBrake(brake: BrakeHold): Promise<void> {
    if (this.sendInFlight || this.stopped || !this.runtime || brake.source !== 'scan' || brake.canSend !== true) return;
    this.sendInFlight = true;
    try {
      const outcome = await this.runtime.restoreHeld(approvalOf(brake)).catch(() => ({ status: 'aborted' as const, reason: 'error' }));
      const reason = outcome.status === 'aborted' && outcome.reason === 'cannot-send' ? 'the vault listing is empty or unstable'
        : outcome.status === 'aborted' && ['pull-transient', 'pull-retry', 'pull-error'].includes(outcome.reason) ? 'the server could not be reached'
          : 'a safety check stopped it';
      if (outcome.status === 'list-changed') this.applyScan(outcome.scan, true);
      else if (outcome.status === 'aborted') {
        if (['pull-alarm', 'trust', 'scan-trust', 'scan-header-alarm'].includes(outcome.reason)) this.stopOnAlarm();
        this.notify(`Slatio Sync: restore did not run: ${reason}. Nothing was changed.`);
      } else if (outcome.status === 'stopped') {
        this.brakeModal?.close();
        this.notify('Slatio Sync: restore stopped before it finished. It finishes the next time Slatio starts. Nothing was deleted.');
      } else {
        this.brakeModal?.close();
        this.notify(`Slatio Sync: restored ${outcome.restored.length} notes. Local versions are in .trash.${outcome.notRestored.length > 0 ? ` ${outcome.notRestored.length} could not be restored.` : ''}`);
      }
      if (outcome.status !== 'list-changed') await this.runScan(false);
    } finally { this.sendInFlight = false; }
  }

  // Keeps the panel's brake in step with a scan. changed marks a list that moved since the dialog was drawn.
  private applyScan(scan: ScanOutcome, changed: boolean): void {
    if (scan.status === 'ok') {
      this.scanBrake = scan.brake ? { source: 'scan', deleted: scan.held.deleted.length, edited: scan.held.edited.length, added: scan.held.added.length, paths: scan.held, hashes: Object.fromEntries(scan.held.hashes), canSend: scan.canSend, changed } : null;
      this.scanNotices = scan.notices;
    }
    this.publish();
  }

  /** Drops a kept entry whose copy file is gone. Never deletes a file. */
  async forgetKept(copyPath: string): Promise<void> {
    this.kept = this.kept.filter(entry => entry.copyPath !== copyPath);
    try { await saveKept(this.stateFiles(), this.kept); } catch (error) { this.log.error('error', { where: 'kept', error }); }
    this.publish();
  }

  /** Pushes the panel data to the status store. Called wherever a field it shows changes. */
  private publish(): void {
    const trust = this.runtime?.trustStatus();
    const trustReason = trust?.alarmed && trust.reason !== 'unchecked' ? (trust.reason ?? 'unknown') : null;
    const restoreReason = this.runtime?.restoreFailure() ?? null;
    // One toast per cause through the usual throttle; the reason names no path.
    if (restoreReason) this.toast('restore', `Slatio Sync stopped. A restore could not finish: ${restoreReason}.`);
    // Paired, gated off by stop or pairing, and no trust alarm: nothing else explains the stop.
    const syncOff = this.stopped && this.session.paired && trustReason === null;
    this.status.set({
      paired: this.session.paired, copied: this.copied, trustReason, storageOk: this.stateReady, settingsValid: this.settingsValid,
      ready: this.runtime?.ready().ok === true, brake: this.scanBrake ?? this.pullBrake, kept: this.kept,
      pullStartedAt: this.pullStartedAt, syncingNow: this.syncingNow, pushing: this.pushing, transient: this.lastTransient,
      pendingCount: this.queue?.pendingCount() ?? 0, vault: this.app.vault.getName(), host: this.pairingHost, device: this.settings.deviceName,
      lastPullAt: this.lastPullAt, lastPushAt: this.lastPushAt, notes: this.panelNotes(),
      stoppedReason: trustReason ? 'integrity check failed' : !this.stateReady ? 'device storage is unavailable' : !this.settingsValid ? 'settings are invalid' : syncOff ? 'sync is off on this device. Restart Obsidian or pair again' : '',
      restoreReason,
      syncOff,
      // Before startSync there is no runtime; a runtime that is not ready never pulls, so it is not loading.
      loading: this.session.paired && !this.stopped && !this.firstPullDone && this.runtime?.ready().ok !== false,
    });
    this.statusChannel?.observe();
  }

  private panelNotes(): string[] {
    const notes: string[] = [];
    const skipped = this.lastPull.skippedLarge + this.skippedLargePushes;
    if (skipped > 0) notes.push(`Skipped ${skipped} large ${skipped === 1 ? 'file' : 'files'}`);
    notes.push(...this.scanNotices);
    if (this.sendNote) notes.push(this.sendNote);
    const stuck = this.queue?.stuckCount() ?? 0;
    if (stuck > 0) notes.push(`${stuck} ${stuck === 1 ? 'edit is' : 'edits are'} stuck and will be retried`);
    return notes;
  }

  /** Keeps the conflict copies this pull made and drops entries whose copy is gone. Never deletes a file. */
  private async keepCopies(conflicts: string[]): Promise<void> {
    try {
      const files = this.app.vault.getFiles().map(file => file.path.normalize('NFC'));
      const found = conflicts.flatMap(path => conflictCopiesOf(path, files).map(copyPath => ({ path, copyPath, at: Date.now() })));
      const kept = keptAfterPull(this.kept, found, new Set(files));
      if (keptChanged(this.kept, kept)) {
        this.kept = kept;
        await saveKept(this.stateFiles(), kept);
      }
    } catch (error) { this.log.error('error', { where: 'kept', error }); }
    this.publish();
  }

  /** Empties the kept-versions list. Never deletes a file. */
  async dismissKept(): Promise<void> {
    this.kept = [];
    try { await saveKept(this.stateFiles(), []); } catch (error) { this.log.error('error', { where: 'kept', error }); }
    this.publish();
  }

  async copyLastLogs(): Promise<void> {
    try { const path = `${this.pluginDir()}/logs/slatio-sync.log`; const text = await this.app.vault.adapter.read(path); const lines = text.trimEnd().split('\n').slice(-200).join('\n'); await navigator.clipboard.writeText(lines); this.notify('Copied the last 200 log lines.'); }
    catch { this.notify('No log file is available to copy.'); }
  }

  /** Sends a pending device name and adopts a newer one from Slatio. Queued: a call during a run starts after it. Never throws. */
  syncDeviceName(): Promise<void> {
    const run = this.renameChain.then(() => this.runDeviceName()).catch(error => { this.log?.warn('rename.failed', { error: error instanceof Error ? error.name : 'unknown' }); });
    this.renameChain = run;
    return run;
  }

  private async runDeviceName(): Promise<void> {
    const settings = this.settings;
    const password = this.secrets.get('password');
    if (!pairGlue.isPaired(settings, this.secrets) || !this.pairingHost || !password) return;
    if (!settings.pendingRename && Date.now() - this.nameCheckedAt < 300_000) return;
    if (!settings.pendingRename) this.nameCheckedAt = Date.now();
    const sent = settings.pendingRename;
    const local = { deviceName: settings.deviceName, nameAt: settings.nameAt ?? 0, pendingRename: sent };
    const link = { pairingHost: this.pairingHost, vaultId: settings.vaultId, deviceId: settings.deviceId, login: settings.username, password };
    let refused = false;
    const log = (event: string, fields: { status: number }) => {
      if (event === 'rename.put' && (fields.status === 400 || fields.status === 404)) refused = true;
      this.log?.info(event, fields);
    };
    const next = await syncDeviceName(local, link, defaultTransport(obsidianApi.requestUrl), log);
    this.settings = settleRename(this.settings, sent, next);
    await this.saveSettings();
    this.publish(); // the settings field refreshes from the status store
    if (refused) this.notify('Slatio did not accept the device name. The last agreed name is kept.');
  }

  async saveSettings(): Promise<{ paired: boolean }> {
    this.log?.setLevel(this.settings.logLevel ?? 'info');
    const saved = await guardedSave(this, async () => saveDeviceState({ session: this.session, settings: this.settings, pairingHost: this.pairingHost, disk: await this.loadData() as Record<string, unknown> | null, local: this.deviceLocal, saveData: data => this.saveData(data) }));
    this.stopped ||= !this.stateReady;
    return saved;
  }

  /** The plugin folder, vault-relative. Obsidian sets manifest.dir; the fallback keeps the config dir in the path. */
  pluginDir(): string { return this.manifest.dir || `${this.app.vault.configDir}/plugins/${this.manifest.id}`; }

  /** Removes the old per-device state from the folder once this device owns it (plan section 4). Never fails load or pairing. */
  private async scrubOldFolderState(): Promise<void> {
    if (mayScrub(this.session, this.stateReady)) await scrubOldState(this.app.vault.adapter, this.pluginDir(), { configDir: this.app.vault.configDir, pluginId: this.manifest.id }, this.log);
  }

  async pairingChanged(paired: boolean): Promise<void> {
    const turn = ++this.pairingTurn;
    // Taken before saveSettings: an unpair may clear the vault id that names this device's store.
    const channelFiles = paired ? null : this.stateFiles();
    let saved: { paired: boolean };
    try { saved = await this.saveSettings(); } catch (error) { this.publish(); throw error; }
    this.copied = false;
    // Halts a running Restore from Slatio before its next move; its restore.json waits for the next start of this pairing.
    this.runtime?.stop();
    this.statusChannel?.stop();
    this.statusChannel = undefined;
    this.statusChannelMessages = []; this.ownWriteWarning = null; this.publishMessages();
    this.status.set({ othersPending: 0, unlisted: [] });
    // A run of the old pairing does not hold up the new one's check.
    this.unlistedRun = undefined;
    if (channelFiles) void clearStatusChannel(channelFiles).catch(() => undefined);
    // A new pairing starts clean: no brakes, notes, transient flag or timestamps from the old one.
    this.scanBrake = null; this.pullBrake = null; this.scanNotices = []; this.sendNote = null;
    this.lastTransient = false; this.lastPullAt = null; this.lastPushAt = null;
    if (!paired) this.kept = [];
    if (paired) await this.scrubOldFolderState();
    // Unpairing clears kept in memory only, so a new pairing reads kept.json back to agree with it.
    if (paired) this.kept = await loadKept(this.stateFiles());
    if (this.intervalId !== undefined) { window.clearInterval(this.intervalId); this.intervalId = undefined; }
    this.poller?.stop();
    this.queue?.dispose();
    for (const ref of this.vaultEventRefs) this.app.vault.offref(ref);
    this.vaultEventRefs = [];
    if (this.runtime) this.drained = Promise.all([this.drained, this.runtime.drain()]);
    delete this.runtime;
    delete this.queue;
    if (paired) {
      // The old runtime may still be applying a pull; the new one reads the same stores, so it starts after that.
      await this.drained;
      // A later change (another restart, or Remove pairing) decides instead.
      if (turn !== this.pairingTurn) return;
    }
    if (!paired) this.stopped = true;
    else { this.stopped = this.unloading.signal.aborted || !this.stateReady || !mayStartSync(this.session, saved.paired); if (!this.stopped) this.startSync(); }
    this.publish();
  }

  private startSync(): void {
    if (this.stopped || !this.stateReady || !this.session.paired) return;
    const deviceId = chooseDeviceId({ settingsId: this.settings.deviceId, storedId: this.session.storedDeviceId, random: b32(crypto.getRandomValues(new Uint8Array(16))) });
    if (this.settings.deviceId !== deviceId) {
      this.settings.deviceId = deviceId;
      void this.saveSettings();
    }
    const io = obsidianVaultIO(this.app);
    const maxHashSize = Platform.isMobile ? 50 * 1024 * 1024 : 200 * 1024 * 1024;
    const hashOf = async (path: string): Promise<string | undefined> => {
      try {
        const stat = await this.app.vault.adapter.stat(path);
        if (!stat || stat.size > maxHashSize) return undefined;
        const bytes = await io.read(path);
        const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const digest = await crypto.subtle.digest('SHA-256', data);
        return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      } catch { return undefined; }
    };
    const transport = loggingTransport(defaultTransport(obsidianApi.requestUrl), this.log);
    const runtime = this.runtime = createRuntime({
      settings: this.settings,
      secrets: this.secrets,
      files: this.stateFiles(),
      io,
      maxFileBytes: maxHashSize,
      transport,
      // Unlogged: the long-poll runs every ~25 s and would flood the log. Failures are logged by the runtime.
      waitTransport: defaultTransport(obsidianApi.requestUrl),
      log: this.log,
      now: Date.now,
      deviceId,
      deviceKey: () => loadDeviceKey(this.deviceDb, obsidianAppId(this.app), this.settings.deviceId),
      onChanged: (paths, deletes = []) => {
        for (const path of paths) this.queue?.notify({ kind: 'modify', path }, { force: true });
        for (const path of deletes) this.queue?.notify({ kind: 'delete', path }, { force: true });
      },
      // A replaced runtime still finishes its queue: its results belong to the old pairing.
      onPulled: result => { if (!this.stopped && this.runtime === runtime) this.afterPull(result, undefined, true); },
      pendingRenameTo: from => this.queue?.renameTarget(from),
      onCaseRenamed: (_from, to) => { if (!this.stopped) new Notice(`Two notes differed only in letter case. One is now "${to}".`); },
    });
    this.poller = createChangePoller({ wait: since => this.runtime!.waitForChange(since), wake: () => this.wakePull() });
    try { this.startStatusChannel(deviceId, transport); }
    catch (error) { this.log?.warn('status.start.failed', { kind: error instanceof Error ? error.name : 'unknown' }); }
    this.queue = new ChangeQueue<PushResult>({
      handler: change => this.stopped ? Promise.resolve({ status: 'refused', reason: 'stopped', detail: 'plugin is stopped' }) : this.trackPush(() => this.runtime!.push(change)),
      log: this.log,
      onResult: result => {
        if (result?.status === 'alarm') this.stopOnAlarm();
        else if (result) {
          if (result.status === 'skipped-large') this.skippedLargePushes++;
          if (result.status === 'refused' || result.status === 'transient') this.lastSyncError = `${result.reason}: ${result.detail}`;
          this.lastTransient = result.status === 'transient';
          if (result.status === 'pushed' || result.status === 'unchanged') this.lastPushAt = Date.now();
          if (result.status === 'refused' || result.status === 'conflict') this.sendNote = `Could not send an edit: ${result.reason}`;
          else if (result.status !== 'transient') this.sendNote = null;
          this.showResultNotice(result);
          this.publish();
        }
      },
      hashOf,
      sizeOf: async path => (await this.app.vault.adapter.stat(path))?.size,
      maxHashSize,
      onQueued: () => this.publish(),
    });
    this.startupScanDone = false;
    this.unlistedAt = 0;
    this.firstPullDone = false;
    this.publish();
    const files = this.stateFiles();
    void files.read('pending.json').then(async text => {
      if (!text || !this.queue || this.stopped) return;
      let paths: unknown;
      try { paths = JSON.parse(text); } catch { return; }
      if (!Array.isArray(paths) || !paths.every(path => typeof path === 'string')) return;
      for (const event of pendingEvents(paths, path => vaultFile(this.app, path) !== null)) this.queue.notify(event);
      await files.write('pending.json', '[]');
    }).catch(() => undefined);
    const ready = () => this.runtime?.ready().ok === true;
    const fileEvent = (kind: 'create' | 'modify' | 'delete') => (file: { path: string }) => {
      if (!ready() || file instanceof TFolder) return;
      this.queue?.notify({ kind, path: file.path.normalize('NFC') });
    };
    for (const ref of [this.app.vault.on('create', fileEvent('create')), this.app.vault.on('modify', fileEvent('modify')), this.app.vault.on('delete', fileEvent('delete')), this.app.vault.on('rename', (file, oldPath) => {
      if (!ready() || file instanceof TFolder) return;
      this.queue?.notify({ kind: 'rename', from: oldPath.normalize('NFC'), to: file.path.normalize('NFC') });
    })]) { this.vaultEventRefs.push(ref); this.registerEvent(ref); }

    const originalWrite = io.write.bind(io);
    const originalTrash = io.trash.bind(io);
    const originalRename = io.rename?.bind(io);
    io.write = async (path, bytes, mtime) => {
      if (bytes.byteLength <= maxHashSize) {
        const digest = await crypto.subtle.digest('SHA-256', bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
        const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
        if (!path.includes(' (conflict, ')) this.queue?.expectWrite(path, hash);
      }
      await originalWrite(path, bytes, mtime);
    };
    io.trash = originalTrash;
    if (originalRename) io.rename = async (from, to) => {
      await originalRename(from, to);
    };
    if (ready()) void this.runPull();
    this.startInterval();
  }

  // Device status channel (STATUS-CHANNEL.md). Its own client; sync never awaits it.
  private startStatusChannel(deviceId: string, transport: Transport): void {
    const { couchUrl, dbName, username, vaultId } = this.settings;
    const password = this.secrets.get('password');
    if (!couchUrl || !password) return;
    this.statusChannel = createStatusChannel({
      couch: new CouchClient({ transport, baseUrl: couchUrl, db: dbName, username, password }),
      deviceId, vid: fromB32(vaultId), authorityPublic: fromB64u(this.secrets.get('authorityPublic') ?? ''),
      vaultKey: kid => {
        const stored: unknown = JSON.parse(this.secrets.get('vaultKeys') ?? 'null');
        const value = isRecord(stored) ? stored[kid] : undefined;
        if (typeof value !== 'string') throw new Error('unknown vault key');
        return fromB64u(value);
      },
      activeKid: () => this.runtime?.activeKid() ?? null,
      plugin: this.manifest.version,
      platform: Platform.isIosApp ? 'ios' : Platform.isAndroidApp ? 'android' : Platform.isMobile ? 'mobile' : 'desktop',
      read: () => this.channelInput(),
      onPeers: othersPending => this.status.set({ othersPending }),
      files: this.stateFiles(),
      onMessages: rows => { this.statusChannelMessages = rows; this.publishMessages(); },
      onShow: row => this.toast('security', `Slatio notice: ${row.title}`),
      log: this.log,
    });
  }

  /** What this device reports about itself. The other devices' count is left out, or two devices would echo each other. */
  private channelInput(): ChannelInput {
    const own = { ...this.status.get(), othersPending: 0 };
    return { ...own, state: deriveState({ ...own, now: Date.now() }), skippedLarge: this.lastPull.skippedLarge + this.skippedLargePushes };
  }

  /** Looks for files Obsidian does not list (unlisted.ts). One run at a time; a call during a run waits for it. Never throws. */
  private checkUnlisted(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.unlistedRun) return this.unlistedRun;
    // A run that outlives its pairing (an unpair or re-pair) must not put its paths into the new one's status.
    const runtime = this.runtime;
    const turn = this.pairingTurn;
    const run = (async () => {
      this.unlistedAt = Date.now();
      try {
        const unlisted = await findUnlisted({
          folders: () => this.app.vault.getAllLoadedFiles().filter(file => file instanceof TFolder).map(file => file.path),
          known: () => new Set(this.app.vault.getAllLoadedFiles().map(file => file.path.normalize('NFC'))),
          adapter: this.app.vault.adapter,
          wait: ms => new Promise(resolve => window.setTimeout(resolve, ms)),
        });
        if (this.stopped || this.runtime !== runtime) return;
        this.status.set({ unlisted });
        if (unlisted.length > 0) this.log?.info('unlisted.found', { count: unlisted.length });
      } catch (error) { this.log?.warn('unlisted.failed', { kind: error instanceof Error ? error.name : 'unknown' }); }
      finally { if (this.pairingTurn === turn) this.unlistedRun = undefined; }
    })();
    this.unlistedRun = run;
    return run;
  }

  dismissMessage(id: string): Promise<void> { return this.statusChannel?.dismiss(id) ?? Promise.resolve(); }

  private startInterval(): void {
    if (this.stopped || this.intervalId !== undefined || !this.runtime) return;
    this.intervalId = this.registerInterval(window.setInterval(() => {
      if (!this.stopped && this.runtime?.ready().ok && this.pullStartedAt === null) void this.runPull();
      if (this.unlistedAt !== 0 && Date.now() - this.unlistedAt >= 600_000 && !(Platform.isMobile && activeDocument.hidden)) void this.checkUnlisted();
    }, 30_000));
    if (this.runtime.ready().ok && !(Platform.isMobile && activeDocument.hidden)) this.poller?.start();
  }

  // The poller's wake: a plain pull, nothing approved. Ends the loop on an alarm; a failed or transient pull is retried after a backoff.
  private async wakePull(): Promise<WakeOutcome> {
    const result = await this.runPull().catch(() => null);
    if (this.stopped) return 'stop';
    if (!result) return 'failed';
    if (result.status === 'alarm') return 'stop';
    return result.status === 'transient' ? 'failed' : 'ok';
  }

  private stopOnAlarm(): void {
    this.poller?.stop();
    if (this.intervalId !== undefined) {
      window.clearInterval(this.intervalId);
      this.intervalId = undefined;
    }
    const trust = this.runtime?.trustStatus();
    this.lastSyncError = trust?.reason === 'revoked' ? REVOKED_NOTICE : trust?.reason === 'needs-pairing' ? REKEY_NOTICE : [trust?.reason, trust?.detail].filter(Boolean).join(': ');
    this.publish();
    if (this.alarmNoticed || this.stopped) return;
    this.alarmNoticed = true;
    this.showResultNotice({ status: 'alarm' }, trust?.reason, trust?.detail);
  }

  // Queues the push events for local files that differ from the sync state; runs through the runtime's serial queue.
  // send (Send changes) approves exactly the held paths the dialog drew; it lifts the brake only when nothing else is held.
  // True when the scan ran to completion (status ok).
  private async runScan(manual: boolean, send?: { approved: ScanApproval; total: number }): Promise<boolean> {
    if (this.stopped || !this.runtime?.ready().ok || !this.queue) return false;
    // A manual rescan first makes Obsidian list what it missed, so the scan sees it.
    if (manual) await this.checkUnlisted();
    if (this.stopped || !this.runtime || !this.queue) return false;
    const scan = await this.runtime.scanLocal(send ? { approved: send.approved } : {}).catch(() => undefined);
    if (this.stopped || !scan || !this.queue) return false;
    // The scan's own trust check failed: stop the loops as a pull alarm does.
    if (scan.status === 'skipped' && (scan.reason === 'trust' || scan.reason === 'header-alarm')) this.stopOnAlarm();
    for (const change of scan.changes) {
      if (change.kind === 'rename') this.queue.notify({ kind: 'rename', from: change.from, to: change.to }, { force: true });
      else this.queue.notify({ kind: change.kind === 'delete' ? 'delete' : 'modify', path: change.path }, { force: true });
    }
    this.applyScan(scan, send !== undefined);
    if (scan.brake) this.showResultNotice({ status: 'brake' });
    if (scan.brake && manual) this.openBrake();
    if (send && scan.status === 'ok' && !scan.brake) this.notify(`Slatio Sync: sending ${send.total} changes.`);
    if (send && scan.status !== 'ok') this.notify('Slatio Sync: nothing was sent; check settings and trust status.');
    if (manual) for (const notice of scan.notices) this.notify(notice);
    if (manual && scan.notices.length === 0) this.notify(scan.status === 'ok' ? `Slatio Sync: rescan queued ${scan.changes.length} changes` : 'Slatio Sync: rescan did not run; check settings and trust status');
    return scan.status === 'ok';
  }

  // The steps after any pull: runPull, and the pull a push runs itself (onPulled). Starts no scan.
  // fromPush: the pull a push ran first. It releases waiting changes only when it applied something, else two held pushes
  // would release each other with no backoff (audit F-08); the 30 s interval pull still releases them.
  private afterPull(result: PullResult, approved?: ReadonlySet<string>, fromPush = false): void {
    this.lastPull = result;
    this.settingsValid = true;
    this.lastTransient = result.status === 'transient';
    this.lastPullAt = Date.now();
    if ((result.unlistedOwnWrites?.length ?? 0) > 0) {
      this.ownWriteWarning = { id: 'own-write-unlisted', type: 'local', title: 'Slatio Sync saw a change it did not make.', sub: 'Open Sync status.', needsYou: false, dismissible: false };
      this.toast('own-write-unlisted', UNLISTED_OWN_WRITE_NOTICE, { label: 'Open Sync status', kind: 'open-panel' });
    } else if (result.status === 'ok') this.ownWriteWarning = null;
    this.publishMessages();
    // A failed Apply keeps the brake on screen; only a fresh pull or a successful one clears it.
    if (result.status === 'brake') this.pullBrake = pullBrakeHold(result.brakeItems ?? [], approved !== undefined);
    else if (!approved || result.status === 'ok') this.pullBrake = null;
    // Not awaited: the kept list must not delay the retry that follows. keepCopies never throws.
    void this.keepCopies(result.conflicts ?? []);
    if (result.status === 'alarm') this.stopOnAlarm();
    else {
      // An Apply reports its own outcome in applyPullBrake, so the generic toast is skipped.
      if (!approved) this.showResultNotice(result, this.runtime?.trustStatus().reason);
      // retryNow only schedules on the watcher's own chain and does not await the push that is running, so it cannot re-enter.
      const applied = result.written + result.trashed + (result.conflicts?.length ?? 0) + (result.moved?.length ?? 0) + (result.restored?.length ?? 0) > 0;
      if (result.status !== 'transient' && (!fromPush || applied)) this.queue?.retryNow();
    }
    this.publish();
    void this.statusChannel?.cycle({ changes: (result.changes ?? 0) > 0 });
    void this.syncDeviceName();
  }

  private publishMessages(): void {
    this.status.set({ messages: [...this.statusChannelMessages, ...(this.ownWriteWarning ? [this.ownWriteWarning] : [])] });
  }

  private async runPull(approved?: ReadonlySet<string>): Promise<PullResult | null> {
    if (this.stopped || !this.runtime?.ready().ok) return null;
    const runtime = this.runtime;
    // Syncing shows only for a pull that outlasts PULL_SYNCING_MS, so the timer re-publishes just past that.
    const slow = window.setTimeout(() => this.publish(), PULL_SYNCING_MS + 1);
    this.pullStartedAt = Date.now();
    this.publish();
    try {
      const result = await runtime.pull(approved);
      // A re-pair during the pull replaced the runtime: this result belongs to the old pairing.
      if (this.stopped || this.runtime !== runtime) return null;
      this.afterPull(result, approved);
      // Once per start, after the first successful pull, so remote state is applied before local files are judged.
      // Only runPull starts it: a scan queued behind the push that made the pull would wait on that same queue.
      // retry counts too: a held record must not keep offline edits unsent. A scan that was skipped runs again after the next pull.
      if ((result.status === 'ok' || result.status === 'retry') && !this.startupScanDone) {
        this.startupScanDone = true;
        void this.runScan(false).then(ran => { if (!ran) this.startupScanDone = false; else void this.checkUnlisted(); });
      }
      return result;
    } catch {
      if (this.runtime !== runtime) return null;
      this.settingsValid = false;
      if (!this.stopped) this.toast('settings', 'Slatio Sync: settings are invalid');
      return null;
    } finally {
      window.clearTimeout(slow);
      this.pullStartedAt = null;
      this.firstPullDone = true;
      this.publish();
    }
  }

  // Wraps one push so the panel can show Syncing while it runs.
  private async trackPush(run: () => Promise<PushResult>): Promise<PushResult> {
    this.pushing = true;
    this.publish();
    try { return await run(); }
    finally { this.pushing = false; this.publish(); void this.statusChannel?.cycle(); void this.syncDeviceName(); }
  }

  /** Runs a pull, then the queue, as the Sync now command does. */
  async syncNow(): Promise<void> {
    if (this.stopped || !this.runtime?.ready().ok) return;
    this.alarmNoticed = false;
    this.syncingNow = true;
    this.publish();
    try {
      await this.runPull();
      if (this.stopped) return;
      await this.queue?.flush();
      if (this.runtime.trustStatus().alarmed || this.lastPull.status === 'alarm') return;
      this.startInterval();
    } finally {
      this.syncingNow = false;
      this.publish();
    }
  }

  private showResultNotice(result: PullResult | PushResult | { status: string }, reason?: string | null, detail?: string | null): void {
    const notice = noticeFor(result, { ...(reason === undefined ? {} : { reason }), ...(detail ? { detail } : {}) });
    if (notice) this.toast(notice.cause, notice.text, notice.action);
  }

  onunload(): void {
    void this.shutDown();
  }

  /** The unload work. Obsidian ignores onunload's return value; tests await this. */
  async shutDown(): Promise<void> {
    this.log?.info('plugin.unload');
    this.stopped = true;
    this.unloading.abort();
    const pending = this.queue?.dispose() ?? [];
    if (pending.length) void this.stateFiles().write('pending.json', JSON.stringify(pending)).catch(() => undefined);
    if (this.intervalId !== undefined) {
      window.clearInterval(this.intervalId);
      this.intervalId = undefined;
    }
    this.poller?.stop();
    this.runtime?.stop();
    this.statusChannel?.stop();
    await this.log?.close();
  }
}
