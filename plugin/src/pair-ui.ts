import { pairWithSlatio, type PairFailure } from './pair-client.js';
import * as pairGlue from './pair-glue.js';
import { redactPairingError } from './pair-glue.js';
import { createSecrets, hasAnyStoredKeys } from './secrets.js';
import { canStoreDeviceIdentity, markersOf, obsidianAppId } from './device-store.js';
import { claimStateScope, indexedDbFileStore, saveDeviceKey, seenStore } from './file-store.js';
import { armReplaceKeys, claimDevice, offerReplaceKeys, takeReplaceKeys } from './device-session.js';
import type { App } from 'obsidian';
import type { obsidianApi } from './obsidian-api.js';
import type SlatioSyncPlugin from './main.js';
import { isOvid, parsePairLink } from '../../packages/sync-format/src/index.js';
import { loggingTransport } from './log-transport.js';

export { type PairFailure };
export function pairResultMessage(reason: PairFailure, detail?: string): string | undefined {
  const message = ({ checkpoint_fork: 'Slatio has a different checkpoint at this generation than this device stored. Nothing was changed.', unavailable: 'This link is no longer valid. Create a new one in Slatio.', denied: 'Slatio did not allow this device.', expired: 'The code expired before you confirmed it. Nothing was paired. Start again.', already_paired: 'This vault is already paired. Remove the pairing first.', link_invalid: 'This is not a valid Slatio pairing link.', bundle_invalid: 'Pairing failed. Nothing was saved.', binding_mismatch: 'This Obsidian vault is paired with another Slatio vault, or this Slatio vault belongs to another Obsidian vault. Release the binding in Slatio (Devices), or use Forget vault binding here.', storage_failed: 'Pairing failed. Nothing was saved.', rate_limited: 'Too many attempts. Try again in a few minutes.', network: 'Could not reach Slatio.', server_outdated: 'This Slatio server is too old for this plugin. Update Slatio, then try again.', key_refused: pairGlue.PAIR_REFUSED, internal: 'Pairing failed inside the plugin' } as Partial<Record<PairFailure, string>>)[reason];
  if (!message) return message;
  return detail ? `${message} (${detail})` : message;
}

/** Refusals get the "Pairing was refused" heading; every other failure is "Pairing failed". */
const REFUSED_REASONS = new Set<string>(['refused', 'denied', 'checkpoint_fork', 'key_refused', 'binding_mismatch']);

/** A never-paired vault with more notes than this gets the merge warning before the claim. */
export const MERGE_WARNING_MIN_NOTES = 3;
export function mergeWarning(ovid: string, noteCount: number): string | null {
  if (ovid || noteCount <= MERGE_WARNING_MIN_NOTES) return null;
  return `This Obsidian vault already holds ${noteCount} notes. If the Slatio vault has notes, both sets are merged into one vault. Continue only if this is the right vault.`;
}

export type RebuiltPairLink ={ ok: true; link: string } | { ok: false; reason: string };

export function rebuildPairLink(params: Record<string, string>): RebuiltPairLink {
  const unexpected = Object.keys(params).find(key => !['v', 'u', 't', 'action', 'vault'].includes(key));
  if (unexpected) return { ok: false, reason: `The link has an unexpected parameter: ${unexpected}` };
  if (!Object.hasOwn(params, 'v')) return { ok: false, reason: 'The link is missing v' };
  if (!Object.hasOwn(params, 'u') || !params.u) return { ok: false, reason: 'The link is missing u (the Slatio address)' };
  if (!Object.hasOwn(params, 't') || !params.t) return { ok: false, reason: 'The link is missing its pairing code' };
  if (params.v !== '1') return { ok: false, reason: 'Unsupported link version' };
  return { ok: true, link: `obsidian://slatio-sync?v=${params.v}&u=${encodeURIComponent(params.u)}&t=${encodeURIComponent(params.t)}` };
}

function invalidPairLinkReason(link: string): string {
  const fallback = 'This is not a valid Slatio pairing link.';
  try {
    const parsedLink = new URL(link);
    if (parsedLink.protocol !== 'obsidian:' || parsedLink.hostname !== 'slatio-sync' || parsedLink.pathname !== '') return fallback;
    const query = link.split('?')[1]?.split('#')[0] ?? '';
    const params = new URLSearchParams(query);
    const names = [...params.keys()];
    const unexpected = names.find(name => !['v', 'u', 't'].includes(name));
    if (unexpected) return `The link has an unexpected parameter: ${unexpected}`;
    if (!params.has('v')) return 'The link is missing v';
    if (!params.has('u') || !params.get('u')) return 'The link is missing u (the Slatio address)';
    if (!params.has('t') || !params.get('t')) return 'The link is missing its pairing code';
    if (params.get('v') !== '1') return 'Unsupported link version';
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.get('t') ?? '')) return 'The pairing code has the wrong length or format.';
    const address = params.get('u') ?? '';
    const server = new URL(address);
    if (!(server.protocol === 'https:' || (server.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(server.hostname)))) return 'The Slatio address must use https.';
    return fallback;
  } catch { return fallback; }
}

export async function startPairing(plugin: SlatioSyncPlugin, link: string, ob: typeof obsidianApi): Promise<void> {
  const { ButtonComponent, Modal, Platform, setIcon, ToggleComponent, requestUrl } = ob;
  // The success and failure dialogs (steps 4 and 5): an icon, a title, one line, and the buttons.
  class OutcomeModal extends Modal {
    constructor(app: App, private icon: string, private tone: 'ok' | 'err', private heading: string, private body: string, private actions: { label: string; cta?: boolean; closes?: boolean; run?: () => void }[]) { super(app); if (Platform.isPhone) this.modalEl.addClass('slatio-sheet'); }
    onOpen(): void { this.titleEl.setText(this.heading); const row = this.contentEl.createDiv({ cls: 'slatio-outcome', attr: { 'data-tone': this.tone } }); setIcon(row.createSpan({ cls: 'slatio-outcome-icon' }), this.icon); row.createSpan({ text: this.body }); const acts = this.contentEl.createDiv({ cls: 'slatio-acts' }); for (const action of this.actions) { const button = new ButtonComponent(acts).setButtonText(action.label); if (action.cta) button.setCta(); button.onClick(() => { action.run?.(); if (action.closes !== false) this.close(); }); } }
  }
  // The dialog holds the failure with a copy of the redacted error; if it cannot open, the notice carries it.
  const showFailure = (heading: string, message: string) => {
    try { new OutcomeModal(plugin.app, 'octagon-x', 'err', heading, message, [{ label: 'Copy details', closes: false, run: () => { void navigator.clipboard.writeText(plugin.lastPairingError); } }, { label: 'Close', cta: true }]).open(); }
    catch { plugin.notify(message); }
  };
  let usedReplace = false;
  let closeConfirm = () => {};
  try {
  const notify = (text: string) => plugin.notify(text);
  if (!link.trim()) { notify('Paste a pairing link first'); return; }
  if (!canStoreDeviceIdentity(plugin.app)) { notify('Pairing needs Obsidian 1.13.0 or later on this device.'); return; }
  let base: string;
  try { base = parsePairLink(link).u; } catch { notify(invalidPairLinkReason(link)); return; }
  plugin.lastPairingBase = base;
  // Every dialog is a bottom sheet on phone (the existing .slatio-sheet class).
  class ConfirmModal extends Modal {
    private done!: (confirmed: boolean) => void;
    result = new Promise<boolean>(resolve => { this.done = resolve; });
    private settled = false;
    // After Pair the dialog stays open while the server answers; closing it then cancels the pairing.
    private connecting = false;
    abandon = () => {};
    // Set by the toggle only when it is offered; the pairing arms the override from it after Pair is confirmed.
    replace = false;
    constructor(app: App, private host: string, private warning: string | null, private offerReplace: boolean) { super(app); if (Platform.isPhone) this.modalEl.addClass('slatio-sheet'); }
    onOpen(): void { this.titleEl.setText(`Pair this vault with ${this.host}?`); this.contentEl.createEl('p', { text: 'Slatio sends the vault keys to this device after you allow it in Slatio.' }); if (this.warning) { const row = this.contentEl.createDiv({ cls: 'slatio-warn-row' }); setIcon(row.createSpan({ cls: 'slatio-warn-icon' }), 'triangle-alert'); row.createSpan({ text: this.warning }); } if (this.offerReplace) { this.contentEl.createEl('p', { text: 'Replace the stored keys' }); new ToggleComponent(this.contentEl).setValue(false).onChange(value => { this.replace = value; }); this.contentEl.createEl('p', { text: 'Another folder on this device that uses this vault will stop working. Leave this off unless you know that is fine.' }); } const acts = this.contentEl.createDiv({ cls: 'slatio-acts' }); new ButtonComponent(acts).setButtonText('Cancel').onClick(() => this.close()); const pair = new ButtonComponent(acts).setButtonText('Pair').setCta(); pair.onClick(() => { if (this.settled) return; this.settled = true; this.connecting = true; pair.setButtonText('Connecting…').setDisabled(true); this.done(true); }); }
    finished(): void { this.connecting = false; this.close(); }
    onClose(): void {
      if (!this.settled) { this.settled = true; this.done(false); }
      else if (this.connecting) { this.connecting = false; this.abandon(); }
    }
  }
  class CodeModal extends Modal {
    private cancel!: () => void;
    private settled = false;
    cancelled = new Promise<void>(resolve => { this.cancel = resolve; });
    constructor(app: App) { super(app); if (Platform.isPhone) this.modalEl.addClass('slatio-sheet'); }
    show(code: string): void { this.open(); this.titleEl.setText('Allow this device in Slatio'); this.contentEl.createEl('p', { text: 'In Slatio open Home, find the waiting device, and type this code.' }); this.contentEl.createDiv({ cls: 'slatio-code', text: code, attr: { 'aria-label': `Pairing code ${[...code.replace(/\s/g, '')].join(' ')}` } }); const status = this.contentEl.createDiv({ cls: 'slatio-wait' }); setIcon(status.createSpan({ cls: 'slatio-status-icon' }), 'clock'); status.createSpan({ text: 'Waiting for you to confirm in Slatio' }); const acts = this.contentEl.createDiv({ cls: 'slatio-acts' }); new ButtonComponent(acts).setButtonText('Cancel').onClick(() => this.close()); }
    onClose(): void { if (!this.settled) { this.settled = true; this.cancel(); } }
  }
  let codeModal: CodeModal | undefined;
  const host = new URL(base).host;
  const notes = plugin.app.vault.getMarkdownFiles().length;
  const warning = mergeWarning(plugin.settings.ovid, notes);
  plugin.log.info('pair.confirm', { notes, warned: warning !== null });
  const storedSecrets = createSecrets(plugin.app.secretStorage, () => plugin.folderVaultId);
  const offerReplace = offerReplaceKeys({ owned: plugin.session.owned, hasStored: plugin.folderVaultId === '' ? hasAnyStoredKeys(plugin.app.secretStorage) : (['password', 'vaultKeys', 'authorityPublic'] as const).some(name => storedSecrets.has(name)) });
  const confirm = new ConfirmModal(plugin.app, host, warning, offerReplace);
  const rawHttp = pairGlue.obsidianHttp(requestUrl);
  const instrumented = loggingTransport({ async request(req) { const response = await rawHttp({ url: req.url, method: req.method as 'GET' | 'POST', ...(req.headers ? { headers: req.headers } : {}), ...(req.body === undefined ? {} : { body: req.body }) }); return { status: response.status, json: response.json, text: JSON.stringify(response.json ?? '') }; } }, plugin.log, path => path.includes('/claim') ? 'pair.claim' : path.includes('/reveal') ? 'pair.reveal' : path.includes('/result') ? 'pair.result' : path.includes('/ack') ? 'pair.ack' : undefined);
  const http = async (req: { url: string; method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }) => { const response = await instrumented.request(req); return { status: response.status, json: response.json ?? null }; };
  // The folder's binding, when other devices are listed for it: a different vault or binding is refused before any write.
  const disk = await plugin.loadData() as Record<string, unknown> | null;
  const folderBinding = markersOf(disk).length > 0 ? { vaultId: typeof disk?.vaultId === 'string' ? disk.vaultId : '', ovid: typeof disk?.ovid === 'string' ? disk.ovid : '' } : undefined;
  // The claim carries the folder's binding even after Forget cleared it in memory only (other devices are listed): Slatio then
  // refuses a different vault before Allow, not after it created a device record and a login.
  const claimOvid = plugin.settings.ovid || (isOvid(folderBinding?.ovid) ? folderBinding.ovid : '');
  const store = pairGlue.makePairStore({
    secretsFor: vaultId => createSecrets(plugin.app.secretStorage, () => vaultId), ownsFolder: () => plugin.session.owned,
    // Armed for one vault: the override applies only when the bundle names that vault. A getter: the dialog may arm it after this store is built.
    get replaceVault() { return plugin.replaceKeys.armed ? plugin.replaceKeys.vaultId : null; },
    loadSettings: () => plugin.settings,
    saveDeviceKey: (deviceId, key) => saveDeviceKey(plugin.deviceDb, obsidianAppId(plugin.app), deviceId, key),
    // Claims the folder, then saves. A save that does not keep this device paired throws, so the secrets are rolled back.
    saveSettings: async settings => {
      // The claim is atomic: if the save does not keep this device paired, the identity, the marker and the session go back.
      const before = { settings: plugin.settings, session: { ...plugin.session } };
      await claimStateScope(obsidianAppId(plugin.app), settings.ovid, plugin.deviceDb);
      plugin.settings = settings; claimDevice(plugin.session);
      let saved = { paired: false };
      try { saved = await plugin.saveSettings(); } catch { /* not kept: restored below */ }
      if (!saved.paired) { plugin.settings = before.settings; Object.assign(plugin.session, before.session); throw new Error('This device could not keep its pairing on disk.'); }
    },
    // The trust floor on disk only rises. The write is awaited; a failed write fails the pairing and rolls back.
    // The trust floor is device-local, per vault id from the bundle. A corrupt stored floor fails the pairing (seenStore throws).
    rememberedStore: ovid => {
      const files = indexedDbFileStore(obsidianAppId(plugin.app), ovid, plugin.deviceDb);
      // A fresh pairing starts empty: its scope is marked before its first write, so no later load adopts unscoped state.
      const claim = () => claimStateScope(obsidianAppId(plugin.app), ovid, plugin.deviceDb);
      return { load: async () => await seenStore(files).load() as pairGlue.Seen, save: async value => { await claim(); await seenStore(files).save(value); }, restore: async value => { await claim(); await files.write('seen.json', JSON.stringify(value)); } };
    },
  });
  const controller = new AbortController();
  plugin.unloading.signal.addEventListener('abort', () => controller.abort(), { once: true });
  confirm.abandon = () => controller.abort();
  closeConfirm = () => confirm.finished();
  const pairStarted = Date.now();
  // isIosApp first: Obsidian also reports isMacOS on iPhone and iPad.
  const deviceName = plugin.settings.deviceName || `Obsidian on ${Platform.isIosApp ? 'iOS' : Platform.isMacOS ? 'macOS' : 'other'}`;
  const result = await pairWithSlatio({ link, deviceName, platform: Platform.isIosApp ? 'ios' : Platform.isMacOS ? 'macos' : 'other', http, confirmHost: async () => {
    try { confirm.open(); } catch {
      plugin.lastPairingError = redactPairingError('Pairing failed: the confirm dialog could not open.', link);
      plugin.log.error('pair.error', { error: plugin.lastPairingError });
      showFailure('Pairing failed', plugin.lastPairingError);
      return false;
    }
    const ok = await confirm.result;
    if (ok && !controller.signal.aborted) { armReplaceKeys(plugin.replaceKeys, plugin.folderVaultId, confirm.replace); notify('Contacting Slatio...'); }
    return ok && !controller.signal.aborted;
  }, showCode: code => { closeConfirm(); codeModal = new CodeModal(plugin.app); codeModal.show(code); void codeModal.cancelled.then(() => controller.abort()); }, alreadyPaired: () => pairGlue.isPaired(plugin.settings, plugin.secrets), ovid: claimOvid, ...(folderBinding ? { folderBinding } : {}), obsidianVaultName: () => plugin.app.vault.getName(), store, now: Date.now, sleep: (ms, signal) => new Promise((resolve, reject) => { const id = window.setTimeout(resolve, ms); signal?.addEventListener('abort', () => { window.clearTimeout(id); reject(new Error('aborted')); }, { once: true }); }), signal: controller.signal });
  closeConfirm();
  codeModal?.close();
  usedReplace = store.replacedExisting();
  if (usedReplace) notify('Replaced the keys stored for this vault in this app.');
  plugin.log.info('pair.result', { reason: result.ok ? 'ok' : result.reason, ...(result.ok ? {} : { detail: result.detail }), ms: Date.now() - pairStarted });
  if (result.ok) plugin.folderVaultId = plugin.settings.vaultId;
  if (result.ok) {
    plugin.log.info('pair.binding', { state: result.binding }); plugin.pairingHost = base.replace(/^https?:\/\//, ''); // with the path: device rename calls build their address from it
    notify(`Paired as ${deviceName}.`);
    // The pairing is committed on disk: a failure to start sync is reported on its own, never as a failed pairing.
    let started = false;
    try { await plugin.pairingChanged(true); started = true; }
    catch (error) { plugin.log.error('pair.error', { error: error instanceof Error ? error.name : 'unknown' }); notify('Paired with Slatio, but sync did not start. Restart Obsidian.'); }
    // Only a started sync earns the "Syncing started" line. The toast above already says the pairing succeeded.
    if (started) { try { new OutcomeModal(plugin.app, 'circle-check', 'ok', 'Paired', `This device is called ${deviceName}. Syncing started.`, [{ label: 'Done', cta: true }]).open(); } catch { /* the toast already reported the pairing */ } }
  }
  else if (result.reason === 'expired') {
    plugin.lastPairingError = redactPairingError(pairResultMessage('expired') as string, link); plugin.log.error('pair.error', { error: plugin.lastPairingError });
    try { new OutcomeModal(plugin.app, 'triangle-alert', 'err', 'Pairing failed', plugin.lastPairingError, [{ label: 'Start again', run: () => plugin.openPairing() }]).open(); }
    catch { plugin.notify(plugin.lastPairingError); }
  }
  else {
    console.warn('[slatio-sync] pairing failed', result.reason, result.detail);
    const message = pairResultMessage(result.reason, result.detail);
    if (message) { plugin.lastPairingError = redactPairingError(message, link); plugin.log.error('pair.error', { error: plugin.lastPairingError }); showFailure(REFUSED_REASONS.has(result.reason) ? 'Pairing was refused' : 'Pairing failed', plugin.lastPairingError); }
  }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const message = `Pairing failed: ${reason}`;
    plugin.lastPairingError = redactPairingError(message, link); plugin.log.error('pair.error', { error: plugin.lastPairingError });
    console.warn('[slatio-sync] pairing failed', 'network', 'pairing setup failed');
    showFailure('Pairing failed', plugin.lastPairingError);
  } finally {
    closeConfirm();
    // The override ends with this pairing: used, or cleared with a notice. It never carries over to another pairing.
    if (takeReplaceKeys(plugin.replaceKeys) && !usedReplace) plugin.notify('The keys replacement was not used and is cleared.');
  }
}

export { redactPairingError } from './pair-glue.js';
