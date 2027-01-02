import { b64u } from '../../packages/sync-format/src/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetTrustMemory } from '../src/device-session.js';
import { claimStateScope, indexedDbFileStore } from '../src/file-store.js';
import { createSecrets } from '../src/secrets.js';
import { StrictSecretStorage } from '../test-support/strict-secret-storage.js';
import { LocalStorageFake } from '../test-support/obsidian-adapter.js';
import { isPaired } from '../src/pair-glue.js';
import { startPairing } from '../src/pair-ui.js';
import type { obsidianApi } from '../src/obsidian-api.js';
import type SlatioSyncPlugin from '../src/main.js';
import { fakeSlatio } from '../test-support/fake-slatio.js';
import { isOvid, newOvid } from '../../packages/sync-format/src/index.js';
import { FakeIndexedDb } from '../test-support/fake-indexeddb.js';

/** One vault id for the fake Slatio: the device store is keyed by it, so seen.json fixtures can name it. */
const FIXED = newOvid();
const storedSeen = (idb: FakeIndexedDb) => JSON.parse(idb.data.get(`appa/${FIXED}/seen.json`) ?? 'null');

const notices: string[] = [];
const modalTitles: string[] = [];
const paragraphs: string[] = [];
const buttons: string[] = [];
class FakeNotice { constructor(message: string) { notices.push(message); } }
class FakeButton {
  text = '';
  setButtonText(value: string) { this.text = value; buttons.push(value); return this; }
  setCta() { return this; }
  setDisabled() { return this; }
  onClick(callback: () => void) { clickable.set(this.text, callback); if (auto && this.text.startsWith('Pair')) callback(); return this; }
}
const icons: string[] = [], labels: string[] = [], modalClasses: string[] = [];
let failOpen = false;
// Dialog titles and texts persist across tests unless reset here.
beforeEach(() => { modalTitles.length = 0; paragraphs.length = 0; });
const shownText = () => [...notices, ...modalTitles, ...paragraphs];
// Records what a dialog shows at any depth: texts into paragraphs, aria labels, and the sheet class.
function fakeEl(): any {
  const record = (options?: { text?: string; attr?: Record<string, string> }) => { if (options?.text) paragraphs.push(options.text); if (options?.attr?.['aria-label']) labels.push(options.attr['aria-label']); return fakeEl(); };
  return { createEl: (_tag: string, options?: { text?: string; attr?: Record<string, string> }) => record(options), createDiv: record, createSpan: record, empty() {}, addClass() {} };
}
class FakeModal {
  titleEl = { text: '', style: {}, setText(value: string) { this.text = value; modalTitles.push(value); } };
  contentEl = fakeEl();
  modalEl = { addClass: (value: string) => { modalClasses.push(value); } };
  constructor(_app: unknown) {}
  open() { openModals.push(this); (this as any).onOpen?.(); if (failOpen && this.titleEl.text.startsWith('Pairing')) throw new Error('cannot open'); }
  close() { const i = openModals.indexOf(this); if (i >= 0) openModals.splice(i, 1); (this as any).onClose?.(); }
}
// The fakes behave like the real components: a toggle changes only when the test plays the user (user()), and
// buttons fire only when the test presses them (clickable), unless auto is on (Pair fires at once, as before).
let auto = true;
const clickable = new Map<string, () => void>();
const toggles: FakeToggle[] = [];
const openModals: unknown[] = [];
class FakeToggle {
  value = false;
  private callback?: (value: boolean) => void;
  constructor(_el: unknown) { toggles.push(this); }
  setValue(value: boolean) { this.value = value; return this; }
  onChange(callback: (value: boolean) => void) { this.callback = callback; return this; }
  user(value: boolean) { this.value = value; this.callback?.(value); }
}
const ob = { ButtonComponent: FakeButton, ToggleComponent: FakeToggle, Modal: FakeModal, Notice: FakeNotice, Platform: { isMacOS: true, isIosApp: false }, requestUrl: vi.fn(), setIcon: (_el: unknown, name: string) => { icons.push(name); } } as unknown as typeof obsidianApi;

function fakePlugin(requestUrl: (request: any) => Promise<any>, notes = 0, disk: Record<string, unknown> | null = null, seen: string | null = null) {
  const secretStorage = new StrictSecretStorage(), secretsStorage = secretStorage.values, files = new Map<string, string>();
  const localStorage = new LocalStorageFake();
  const idb = new FakeIndexedDb();
  if (seen !== null) idb.data.set(`appa/${FIXED}/seen.json`, seen);
  const localApi = { loadLocalStorage: (key: string) => localStorage.loadLocalStorage(key), saveLocalStorage: (key: string, data: unknown) => localStorage.saveLocalStorage(key, data) };
  const plugin: any = {
    settings: { couchUrl: '', dbName: '', username: '', vaultId: '', deviceName: '', ovid: '' },
    secrets: createSecrets(secretStorage, () => plugin.settings.vaultId),
    session: { owned: false, paired: false, source: 'legacy', storedDeviceId: '', localMarker: '', claimed: false },
    replaceKeys: { armed: false, vaultId: '' }, folderVaultId: '',
    app: { appId: 'appa', secretStorage, ...localApi, vault: { getName: () => 'Test vault', getMarkdownFiles: () => Array.from({ length: notes }, (_, i) => ({ path: `note-${i}.md` })),adapter: { exists: async (path: string) => files.has(path), read: async (path: string) => { if (!files.has(path)) throw new Error('missing'); return files.get(path)!; }, write: async (path: string, text: string) => { files.set(path, text); } } } },
    unloading: new AbortController(), deviceDb: idb.asFactory(), manifest: { dir: 'plugins/test', id: 'test' }, saveSettings: vi.fn(async () => ({ paired: true })), loadData: async () => disk, pairingChanged: vi.fn(async () => {}), notify: (message: string) => { notices.push(message); }, log: { info: vi.fn(), error: vi.fn(), span: () => ({ end: vi.fn(), fail: vi.fn() }) },
  };
  return { plugin: plugin as SlatioSyncPlugin & { lastPairingError: string }, requestUrl, idb };
}

describe('pairing UI flow', () => {
  it('shows Connecting while the server answers, then leaves no confirm dialog open', async () => {
    buttons.length = 0; openModals.length = 0;
    const requestUrl = vi.fn(async () => { expect(buttons).toContain('Connecting…'); expect(openModals).toHaveLength(1); throw new Error('offline'); });
    const { plugin } = fakePlugin(requestUrl);
    await startPairing(plugin, `obsidian://slatio-sync?v=1&u=${encodeURIComponent('https://slatio.example.test')}&t=${'A'.repeat(43)}`, { ...ob, requestUrl } as never);
    expect(requestUrl).toHaveBeenCalled();
    expect(openModals).toHaveLength(1); // only the failure dialog
  });

  it('rejects an empty link before network access', async () => {
    notices.length = 0;
    const requestUrl = vi.fn(), { plugin, idb } = fakePlugin(requestUrl);
    await startPairing(plugin, '  \n ', ob);
    expect(notices).toContain('Paste a pairing link first');
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it('rejects a malformed link before network access', async () => {
    notices.length = 0;
    const requestUrl = vi.fn(), { plugin, idb } = fakePlugin(requestUrl);
    await startPairing(plugin, 'garbage', ob);
    expect(notices).toContain('This is not a valid Slatio pairing link.');
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it('explains an incorrectly sized token without revealing its value', async () => {
    notices.length = 0;
    const requestUrl = vi.fn(), { plugin, idb } = fakePlugin(requestUrl);
    const token = 'SECRET_TOKEN';
    await startPairing(plugin, `obsidian://slatio-sync?v=1&u=https%3A%2F%2Fslatio.example&t=${token}`, ob);
    expect(notices[0]).toContain('length');
    expect(notices[0]).not.toContain(token);
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it('shows safe diagnostic details for an HTTP failure without throwing', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), token = new URLSearchParams(fake.link.split('?')[1]).get('t')!;
    const { plugin, idb } = fakePlugin(async () => ({ status: 500, json: { error: 'internal' } }));
    await expect(startPairing(plugin, fake.link, { ...ob, requestUrl: async () => ({ status: 500, json: { error: 'internal' } }) } as unknown as typeof ob)).resolves.toBeUndefined();
    expect(shownText()).toContain('Could not reach Slatio. (claim: HTTP 500 internal)');
    expect(plugin.lastPairingError).toBe('Could not reach Slatio. (claim: HTTP 500 internal)');
    expect(shownText().join('\n')).not.toContain(token);
    expect(plugin.lastPairingError).not.toContain(token);
  });

  it('a server without pairing protocol 2 gets the update message, and no reveal or code', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), urls: string[] = [];
    const { plugin } = fakePlugin(fake.requestUrl);
    const oldServer = async (req: any) => { urls.push(req.url); return { status: 400, json: { error: 'bad_request' } }; };
    await startPairing(plugin, fake.link, { ...ob, requestUrl: oldServer } as unknown as typeof ob);
    expect(plugin.lastPairingError).toBe('This Slatio server is too old for this plugin. Update Slatio, then try again.');
    expect(urls).toEqual(['https://slatio.test/sync/pair/claim']);
    expect(modalTitles).not.toContain('Allow this device in Slatio');
    expect(plugin.pairingChanged).not.toHaveBeenCalled();
  });

  it('redacts token text when the request fails with a secret-bearing error', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), token = 'A'.repeat(43), { plugin, idb } = fakePlugin(async () => { throw new Error(`request failed t=${token}`); });
    await expect(startPairing(plugin, fake.link, { ...ob, requestUrl: async () => { throw new Error(`request failed t=${token}`); } } as unknown as typeof ob)).resolves.toBeUndefined();
    expect(shownText().some(message => message.includes('Could not reach Slatio. (claim: no response'))).toBe(true);
    expect(plugin.lastPairingError).not.toContain(token);
    expect(plugin.lastPairingError).not.toContain(fake.link);
  });

  it('shows the six-digit comparison code on the happy path', async () => {
    notices.length = 0;
    modalTitles.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), api = { ...ob, requestUrl: fake.requestUrl } as typeof ob, { plugin, idb } = fakePlugin(fake.requestUrl);
    await startPairing(plugin, fake.link, api);
    expect(notices).toContain('Contacting Slatio...');
    expect(notices).toContain('Paired as Obsidian on macOS.');
    expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
    expect(isPaired(plugin.settings, plugin.secrets)).toBe(true);
    expect(modalTitles).toContain('Allow this device in Slatio');
    expect(paragraphs.some(text => /^\d{3} \d{3}$/.test(text))).toBe(true);
    expect(labels.some(label => /^Pairing code \d( \d){5}$/.test(label))).toBe(true);
  });

  describe('merge warning', () => {
    const warning = (n: number) => `This Obsidian vault already holds ${n} notes. If the Slatio vault has notes, both sets are merged into one vault. Continue only if this is the right vault.`;
    const BOUND = 'e'.repeat(26);
    const run = async (notes: number, bound = '') => {
      paragraphs.length = 0; buttons.length = 0; notices.length = 0;
      const fake = await fakeSlatio(bound ? { bound } : {}), { plugin, idb } = fakePlugin(fake.requestUrl, notes);
      if (bound) plugin.settings.ovid = bound;
      await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
      return { plugin, notices: [...notices] };
    };

    it('warns before a never-paired vault with notes is merged, and offers Pair', async () => {
      const { plugin, notices: shown } = await run(4);
      expect(paragraphs).toContain(warning(4));
      expect(buttons).toContain('Pair');
      expect(buttons).not.toContain('Pair and merge');
      expect(plugin.log.info).toHaveBeenCalledWith('pair.confirm', { notes: 4, warned: true });
      expect(shown).toContain('Paired as Obsidian on macOS.');
    });

    it('adds no warning with three notes', async () => {
      const { plugin } = await run(3);
      expect(paragraphs.some(text => text.includes('already holds'))).toBe(false);
      expect(buttons).toContain('Pair');
      expect(plugin.log.info).toHaveBeenCalledWith('pair.confirm', { notes: 3, warned: false });
    });

    it('adds no warning for an already-bound vault with many notes', async () => {
      const { plugin } = await run(400, BOUND);
      expect(paragraphs.some(text => text.includes('already holds'))).toBe(false);
      expect(buttons).toContain('Pair');
      expect(plugin.log.info).toHaveBeenCalledWith('pair.confirm', { notes: 400, warned: false });
    });
  });

  describe('vault binding', () => {
    const OTHER = 'e'.repeat(26), MISMATCH = 'This Obsidian vault is paired with another Slatio vault, or this Slatio vault belongs to another Obsidian vault. Release the binding in Slatio (Devices), or use Forget vault binding here.';
    const pairWith = (fake: Awaited<ReturnType<typeof fakeSlatio>>, plugin: any) => startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);

    it('stores the server binding on the first pairing and sends the vault name', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl);
      await pairWith(fake, plugin);
      expect(notices).toContain('Paired as Obsidian on macOS.');
      expect(isOvid(plugin.settings.ovid)).toBe(true);
      expect(plugin.settings.ovid).toBe(fake.binding());
      expect(fake.claims[0]).not.toHaveProperty('ovid');
      expect(fake.claims[0]!.ovname).toBe('Test vault');
    });

    it('adopts the bound binding for an Obsidian vault without one', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: OTHER }), { plugin, idb } = fakePlugin(fake.requestUrl);
      await pairWith(fake, plugin);
      expect(notices).toContain('Paired as Obsidian on macOS.');
      expect(plugin.settings.ovid).toBe(OTHER);
    });

    it('refuses a device whose binding differs: nothing stored, the reason shown', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: OTHER }), { plugin, idb } = fakePlugin(fake.requestUrl);
      plugin.settings.ovid = 'a'.repeat(26);
      await pairWith(fake, plugin);
      expect(shownText()).toContain(MISMATCH);
      expect(isPaired(plugin.settings, plugin.secrets)).toBe(false);
      expect(plugin.settings.ovid).toBe('a'.repeat(26));
      expect(fake.claims).toHaveLength(1);
      expect(plugin.saveSettings).not.toHaveBeenCalled();
    });

    it('refuses an old-format bundle with the update hint and stores nothing', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bundleVersion: 1 }), { plugin, idb } = fakePlugin(fake.requestUrl);
      await pairWith(fake, plugin);
      expect(shownText()).toContain('Pairing failed. Nothing was saved. (unsupported bundle version: update the plugin or the server)');
      expect(isPaired(plugin.settings, plugin.secrets)).toBe(false);
      expect(plugin.settings.ovid).toBe('');
      expect((plugin.app.secretStorage as unknown as StrictSecretStorage).values.size).toBe(0);
    });

    it('keeps the binding out of secret storage and out of logs', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: OTHER }), { plugin, idb } = fakePlugin(fake.requestUrl);
      await pairWith(fake, plugin);
      const values = (plugin.app.secretStorage as unknown as StrictSecretStorage).values;
      expect([...values.values()].some(value => value.includes(OTHER))).toBe(false);
      const info = plugin.log.info as unknown as { mock: { calls: unknown[] } }, error = plugin.log.error as unknown as { mock: { calls: unknown[] } };
      expect(JSON.stringify([info.mock.calls, error.mock.calls])).not.toContain(OTHER);
      expect(info.mock.calls).toContainEqual(['pair.binding', { state: 'assigned' }]);
    });
  });
  it('uses the path of the Slatio address for every pairing call and keeps it for the device rename calls', async () => {
    const fake = await fakeSlatio({ base: 'https://example.com/slatio' }), { plugin } = fakePlugin(fake.requestUrl);
    const urls: string[] = [];
    await startPairing(plugin, fake.link, { ...ob, requestUrl: (req: any) => { urls.push(req.url.split('?')[0]); return fake.requestUrl(req); } } as unknown as typeof ob);
    expect(urls).toEqual(['https://example.com/slatio/sync/pair/claim', 'https://example.com/slatio/sync/pair/reveal', 'https://example.com/slatio/sync/pair/result', 'https://example.com/slatio/sync/pair/ack']);
    expect(modalTitles).toContain('Pair this vault with example.com?');
    expect(plugin.pairingHost).toBe('example.com/slatio');
    expect(plugin.lastPairingBase).toBe('https://example.com/slatio');
  });

  it('unloading the plugin during a pairing stops it before anything is stored', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl);
    await startPairing(plugin, fake.link, { ...ob, requestUrl: (req: any) => { if (req.url.includes('/result?')) plugin.unloading.abort(); return fake.requestUrl(req); } } as unknown as typeof ob);
    expect((plugin.app.secretStorage as unknown as StrictSecretStorage).values.size).toBe(0);
    expect(idb.data.size).toBe(0);
    expect(plugin.saveSettings).not.toHaveBeenCalled();
    expect(plugin.pairingChanged).not.toHaveBeenCalled();
  });

  it('H1: a save that does not keep this device paired rolls back the secrets this pairing wrote and does not start sync', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl);
    plugin.saveSettings = vi.fn(async () => ({ paired: false }));
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect([...(plugin.app.secretStorage as unknown as StrictSecretStorage).values.values()].filter(value => value !== '')).toEqual([]);
    expect(plugin.pairingChanged).not.toHaveBeenCalledWith(true);
    expect(shownText().some(text => /Pairing failed/.test(text))).toBe(true);
  });

  it('H2: a fresh pairing succeeds and seeds seen.json with the bundle floor', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl);
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
    expect(storedSeen(idb)).toMatchObject({ checkpoint: { gen: 2 } });
  });

  it('a fresh pairing leaves unscoped state of an older version alone and writes only its own scope', async () => {
    const fake = await fakeSlatio({ bound: FIXED });
    const { plugin, idb } = fakePlugin(fake.requestUrl);
    idb.data.set(`${FIXED}/pending.json`, '["x.md"]');
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
    expect(idb.data.get(`${FIXED}/pending.json`)).toBe('["x.md"]');
    const keys = [`${FIXED}/pending.json`, `appa/${FIXED}/scoped`, `appa/${FIXED}/seen.json`].sort();
    expect([...idb.data.keys()].filter(key => !key.startsWith('appa/device-key/')).sort()).toEqual(keys);
    // The long-term device key is kept beside the state, non-extractable.
    const [deviceKey] = [...idb.data.entries()].filter(([key]) => key.startsWith('appa/device-key/')).map(([, value]) => value as unknown as CryptoKey);
    expect(deviceKey).toMatchObject({ type: 'private', extractable: false });
    // Trust reset empties everything but the marker, so the next load still takes nothing.
    await resetTrustMemory(indexedDbFileStore('appa', FIXED, idb.asFactory()));
    await claimStateScope('appa', FIXED, idb.asFactory(), async () => false);
    expect([...idb.data.keys()].filter(key => !key.startsWith('appa/device-key/')).sort()).toEqual([`${FIXED}/pending.json`, `appa/${FIXED}/scoped`].sort());
  });

  it('H6: a pairing committed on disk is not reported as failed when starting sync throws', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl);
    plugin.pairingChanged = vi.fn(async () => { throw new Error('sync start failed'); });
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect(isPaired(plugin.settings, plugin.secrets)).toBe(true);
    expect(shownText().some(text => /Pairing failed/.test(text))).toBe(false);
    expect(notices.some(text => /sync did not start/.test(text))).toBe(true);
  });

  it('M2: a copy whose folder is bound to another vault is refused before any write, and writes no seen.json', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), disk = { vaultId: 'other-vault', ovid: 'x'.repeat(26), deviceMarkers: ['d'.repeat(32)] };
    const { plugin, idb } = fakePlugin(fake.requestUrl, 0, disk);
    const read = vi.spyOn(plugin.app.vault.adapter, 'read'), write = vi.spyOn(plugin.app.vault.adapter, 'write');
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect((plugin.app.secretStorage as unknown as StrictSecretStorage).values.size).toBe(0);
    expect(plugin.pairingChanged).not.toHaveBeenCalledWith(true);
    expect(shownText().some(text => /paired with another Slatio vault/.test(text))).toBe(true);
    const touched = [...read.mock.calls, ...write.mock.calls].map(call => String(call[0]));
    expect(touched.filter(path => /seen\.json$/.test(path))).toEqual([]);
    // Nothing reached the device store either: it holds no floor and no other state for this vault.
    expect(idb.data.size).toBe(0);
    expect(idb.opens).toBe(0);
  });
});

describe('Forget vault binding in a folder that lists another device', () => {
  const OLD = 'e'.repeat(26), disk = (vaultId: string, ovid: string) => ({ vaultId, ovid, deviceMarkers: ['d'.repeat(32)] });

  it('a different Slatio vault is refused at the claim, before Allow', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl, 0, disk('old-vault', OLD));
    const urls: string[] = [];
    await startPairing(plugin, fake.link, { ...ob, requestUrl: (req: any) => { urls.push(req.url); return fake.requestUrl(req); } } as unknown as typeof ob);
    expect(fake.claims.map((claim: any) => claim.ovid)).toEqual([OLD]);
    expect(urls).toEqual(['https://slatio.test/sync/pair/claim']);
    expect(plugin.pairingChanged).not.toHaveBeenCalled();
  });

  it('the same Slatio vault still pairs', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl, 0, disk(fake.vid, FIXED));
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
    expect(plugin.settings.ovid).toBe(FIXED);
  });
});

describe('pairing dialogs: steps 2 to 5 presentation', () => {
  beforeEach(() => { auto = true; clickable.clear(); openModals.length = 0; notices.length = 0; paragraphs.length = 0; modalTitles.length = 0; buttons.length = 0; icons.length = 0; labels.length = 0; modalClasses.length = 0; failOpen = false; });
  afterEach(() => { vi.unstubAllGlobals(); failOpen = false; });
  const pair = (fake: Awaited<ReturnType<typeof fakeSlatio>>, plugin: any, api = ob) => startPairing(plugin, fake.link, { ...api, requestUrl: fake.requestUrl } as typeof ob);

  it('step 2 names the host, shows the merge warning with an alert icon, and puts Cancel before Pair', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl, 4);
    await pair(fake, plugin);
    expect(modalTitles.some(title => /^Pair this vault with .+\?$/.test(title))).toBe(true);
    expect(paragraphs).toContain('Slatio sends the vault keys to this device after you allow it in Slatio.');
    expect(icons).toContain('triangle-alert');
    expect(buttons.indexOf('Cancel')).toBeLessThan(buttons.indexOf('Pair'));
  });

  it('step 3 shows the instruction, the grouped code with spaced digits for screen readers, and the waiting line', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl);
    await pair(fake, plugin);
    expect(modalTitles).toContain('Allow this device in Slatio');
    expect(paragraphs).toContain('In Slatio open Home, find the waiting device, and type this code.');
    expect(icons).toContain('clock');
    expect(paragraphs).toContain('Waiting for you to confirm in Slatio');
  });

  it('step 4 shows Paired with the device name and Done, and the toast names the device', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl);
    await pair(fake, plugin);
    expect(notices).toContain('Paired as Obsidian on macOS.');
    expect(modalTitles).toContain('Paired');
    expect(paragraphs).toContain('This device is called Obsidian on macOS. Syncing started.');
    expect(icons).toContain('circle-check');
    expect(buttons).toContain('Done');
  });

  it('when sync does not start, keeps the existing message and claims no sync', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl);
    plugin.pairingChanged = vi.fn(async () => { throw new Error('sync start failed'); });
    await pair(fake, plugin);
    expect(notices).toContain('Paired with Slatio, but sync did not start. Restart Obsidian.');
    expect(modalTitles).not.toContain('Paired');
    expect(paragraphs.some(text => /Syncing started/.test(text))).toBe(false);
  });

  it('step 5 titles a refusal Pairing was refused, with Copy details and Close, and shows no toast', async () => {
    const fake = await fakeSlatio({ bound: 'e'.repeat(26) }), { plugin } = fakePlugin(fake.requestUrl);
    plugin.settings.ovid = 'a'.repeat(26);
    await pair(fake, plugin);
    expect(modalTitles).toContain('Pairing was refused');
    expect(icons).toContain('octagon-x');
    expect(buttons).toEqual(expect.arrayContaining(['Copy details', 'Close']));
    expect(notices.some(text => /another Slatio vault/.test(text))).toBe(false);
  });

  it('step 5 titles other failures Pairing failed', async () => {
    const fake = await fakeSlatio({ bundleVersion: 1 }), { plugin } = fakePlugin(fake.requestUrl);
    await pair(fake, plugin);
    expect(modalTitles).toContain('Pairing failed');
    expect(modalTitles).not.toContain('Pairing was refused');
    expect(paragraphs).toContain('Pairing failed. Nothing was saved. (unsupported bundle version: update the plugin or the server)');
  });

  it('Copy details copies the redacted error, never the link or the token', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const fake = await fakeSlatio({ bundleVersion: 1 }), { plugin } = fakePlugin(fake.requestUrl);
    await pair(fake, plugin);
    clickable.get('Copy details')!();
    expect(writeText).toHaveBeenCalledWith(plugin.lastPairingError);
    const copied = String(writeText.mock.calls[0]![0]);
    expect(copied).not.toContain(fake.link);
    expect(copied).not.toContain(new URLSearchParams(fake.link.split('?')[1]).get('t')!);
  });

  it('if the failure dialog cannot open, the message goes to a notice', async () => {
    failOpen = true;
    const fake = await fakeSlatio({ bundleVersion: 1 }), { plugin } = fakePlugin(fake.requestUrl);
    await pair(fake, plugin);
    expect(notices).toContain('Pairing failed. Nothing was saved. (unsupported bundle version: update the plugin or the server)');
  });

  it('on a phone the dialogs use the slatio-sheet class', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl);
    await pair(fake, plugin, { ...ob, Platform: { isMacOS: false, isIosApp: true, isPhone: true } } as typeof ob);
    expect(modalClasses).toContain('slatio-sheet');
  });

  // Obsidian reports isMacOS true on iPhone and iPad too, so iOS must be checked first.
  const claimAs = async (Platform: Record<string, boolean>, deviceName = '') => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl);
    plugin.settings.deviceName = deviceName;
    await pair(fake, plugin, { ...ob, Platform } as unknown as typeof ob);
    return fake.claims[0];
  };

  it('an iOS app pairs as Obsidian on iOS with platform ios, even though isMacOS is also true', async () => {
    const claim = await claimAs({ isMacOS: true, isIosApp: true, isPhone: true });
    expect(claim).toMatchObject({ name: 'Obsidian on iOS', platform: 'ios' });
  });

  it('macOS pairs as Obsidian on macOS with platform macos', async () => {
    expect(await claimAs({ isMacOS: true, isIosApp: false })).toMatchObject({ name: 'Obsidian on macOS', platform: 'macos' });
  });

  it('other pairs as Obsidian on other with platform other', async () => {
    expect(await claimAs({ isMacOS: false, isIosApp: false })).toMatchObject({ name: 'Obsidian on other', platform: 'other' });
  });

  it('a user-set device name is kept on iOS; the platform is still ios', async () => {
    expect(await claimAs({ isMacOS: true, isIosApp: true, isPhone: true }, 'Test phone')).toMatchObject({ name: 'Test phone', platform: 'ios' });
  });
});

describe('round 4 pairing findings (written red first)', () => {
  const D = (n: number) => b64u(new Uint8Array(32).fill(n));

  it('H: a fresh owner whose stored floor is lower gets the bundle floor on disk, awaited before success', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl, 0, null, JSON.stringify({ checkpoint: { gen: 1, digest: D(1), v: 1 } }));
    plugin.session.owned = true;
    vi.spyOn(plugin.app.vault.adapter, 'write');
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
    expect(storedSeen(idb)).toMatchObject({ checkpoint: { gen: 2 } });
  });

  it('H: a stored floor higher than the bundle is kept on disk', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl, 0, null, JSON.stringify({ checkpoint: { gen: 9, digest: D(3), v: 1 } }));
    vi.spyOn(plugin.app.vault.adapter, 'write');
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
    expect(storedSeen(idb)).toMatchObject({ checkpoint: { gen: 9, digest: D(3) } });
  });

  it('H: a copy paired into a folder with another device seen.json keeps that floor', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), disk = { deviceMarkers: ['d'.repeat(32)] };
    const { plugin, idb } = fakePlugin(fake.requestUrl, 0, disk, JSON.stringify({ checkpoint: { gen: 9, digest: D(4), v: 1 } }));
    vi.spyOn(plugin.app.vault.adapter, 'write');
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
    expect(storedSeen(idb)).toMatchObject({ checkpoint: { gen: 9, digest: D(4) } });
  });

  it('H: a floor write that fails rolls back the pairing secrets and does not report success', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl);
    idb.failWrite = new Error('disk full');
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect([...(plugin.app.secretStorage as unknown as StrictSecretStorage).values.values()].filter(value => value !== '')).toEqual([]);
    expect(plugin.pairingChanged).not.toHaveBeenCalledWith(true);
    expect(shownText().some(text => /Pairing failed/.test(text))).toBe(true);
  });

  it('M1: a pairing that ends without using the armed override clears it and says so', async () => {
    notices.length = 0;
    const fake = await fakeSlatio({ bound: 'e'.repeat(26) }), { plugin, idb } = fakePlugin(fake.requestUrl);
    plugin.replaceKeys = { armed: true, vaultId: 'vault-1' };
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect(plugin.replaceKeys.armed).toBe(false);
    expect(notices.some(text => /replacement was not used and is cleared/.test(text))).toBe(true);
  });

describe('pairing dialog offers to replace stored keys (0.0.41)', () => {
  const hint = 'Another folder on this device that uses this vault will stop working. Leave this off unless you know that is fine.';
  const refusal = /Keys for this vault are already stored in this app\. Pair again and turn on Replace the stored keys in this dialog\.$/;
  beforeEach(() => { auto = true; toggles.length = 0; clickable.clear(); openModals.length = 0; notices.length = 0; paragraphs.length = 0; });
  afterEach(() => { auto = true; });
  const storeKeys = (plugin: any, vaultId: string) => { createSecrets(plugin.app.secretStorage, () => vaultId).set('password', 'stored-password'); };
  // Opens the dialog without pressing anything; the test then plays the user.
  async function openDialog(plugin: any, fake: Awaited<ReturnType<typeof fakeSlatio>>) {
    auto = false;
    const run = startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    for (let i = 0; i < 100 && !clickable.has('Pair'); i++) await new Promise(resolve => setTimeout(resolve, 0));
    return { run };
  }

  it('shows the toggle, labelled and with its warning, only for a folder this device does not own with keys stored for its vault', async () => {
    const fake = await fakeSlatio();
    const { plugin } = fakePlugin(fake.requestUrl);
    plugin.folderVaultId = fake.vid; storeKeys(plugin, fake.vid);
    await startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    expect(toggles.length).toBe(1);
    expect(paragraphs).toContain('Replace the stored keys');
    expect(paragraphs).toContain(hint);
  });

  it('shows no toggle for an owned folder or when no keys are stored for its vault', async () => {
    const owned = await fakeSlatio();
    const ownedPlugin = fakePlugin(owned.requestUrl).plugin;
    ownedPlugin.session.owned = true; ownedPlugin.folderVaultId = owned.vid; storeKeys(ownedPlugin, owned.vid);
    await startPairing(ownedPlugin, owned.link, { ...ob, requestUrl: owned.requestUrl } as typeof ob);
    const none = await fakeSlatio();
    const nonePlugin = fakePlugin(none.requestUrl).plugin;
    nonePlugin.folderVaultId = none.vid;
    await startPairing(nonePlugin, none.link, { ...ob, requestUrl: none.requestUrl } as typeof ob);
    expect(toggles.length).toBe(0);
  });

  it('the toggle starts off and arms nothing until the user turns it on', async () => {
    const fake = await fakeSlatio();
    const { plugin } = fakePlugin(fake.requestUrl);
    plugin.folderVaultId = fake.vid; storeKeys(plugin, fake.vid);
    const { run } = await openDialog(plugin, fake);
    expect(toggles.at(-1)!.value).toBe(false);
    expect(plugin.replaceKeys.armed).toBe(false);
    clickable.get('Cancel')!();
    await run;
  });

  it('turning the toggle on and pressing Pair arms the override for the folder vault and replaces the stored keys', async () => {
    const fake = await fakeSlatio();
    const { plugin } = fakePlugin(fake.requestUrl);
    plugin.folderVaultId = fake.vid; storeKeys(plugin, fake.vid);
    const { run } = await openDialog(plugin, fake);
    toggles.at(-1)!.user(true);
    clickable.get('Pair')!();
    await run;
    expect(notices).toContain('Replaced the keys stored for this vault in this app.');
    expect(notices.some(text => /replacement was not used/.test(text))).toBe(false);
    expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
  });

  it('leaving the toggle off keeps the refusal, whole, and says where the override is', async () => {
    const fake = await fakeSlatio();
    const { plugin } = fakePlugin(fake.requestUrl);
    plugin.folderVaultId = fake.vid; storeKeys(plugin, fake.vid);
    const { run } = await openDialog(plugin, fake);
    clickable.get('Pair')!();
    await run;
    expect(shownText().some(text => refusal.test(text))).toBe(true);
    expect(plugin.pairingChanged).not.toHaveBeenCalledWith(true);
    expect(plugin.replaceKeys.armed).toBe(false);
  });

  it('turning the toggle on and then pressing Cancel arms nothing and runs no pairing', async () => {
    const fake = await fakeSlatio();
    const { plugin } = fakePlugin(fake.requestUrl);
    plugin.folderVaultId = fake.vid; storeKeys(plugin, fake.vid);
    const { run } = await openDialog(plugin, fake);
    toggles.at(-1)!.user(true);
    clickable.get('Cancel')!();
    await run;
    expect(plugin.replaceKeys.armed).toBe(false);
    expect(fake.claims).toHaveLength(0);
    expect(plugin.pairingChanged).not.toHaveBeenCalled();
    expect(notices.some(text => /Replaced the keys/.test(text))).toBe(false);
  });

  it('turning the toggle on and then closing the dialog with X arms nothing and runs no pairing', async () => {
    const fake = await fakeSlatio();
    const { plugin } = fakePlugin(fake.requestUrl);
    plugin.folderVaultId = fake.vid; storeKeys(plugin, fake.vid);
    const { run } = await openDialog(plugin, fake);
    toggles.at(-1)!.user(true);
    (openModals.at(-1) as { close(): void }).close();
    await run;
    expect(plugin.replaceKeys.armed).toBe(false);
    expect(fake.claims).toHaveLength(0);
    expect(plugin.pairingChanged).not.toHaveBeenCalled();
  });

  it('turning the toggle on does not apply when the bundle names another vault', async () => {
    const fake = await fakeSlatio();
    const { plugin } = fakePlugin(fake.requestUrl);
    plugin.folderVaultId = 'vault-folder'; storeKeys(plugin, 'vault-folder'); storeKeys(plugin, fake.vid);
    const { run } = await openDialog(plugin, fake);
    toggles.at(-1)!.user(true);
    clickable.get('Pair')!();
    await run;
    expect(notices.some(text => /Replaced the keys/.test(text))).toBe(false);
    expect(shownText().some(text => /Keys for this vault are already stored in this app/.test(text))).toBe(true);
    expect(notices.some(text => /replacement was not used and is cleared/.test(text))).toBe(true);
  });
});

  describe('round 5 pairing findings (written red first)', () => {
    const snapshot = (plugin: any) => JSON.stringify({ settings: plugin.settings, session: plugin.session, folderVaultId: plugin.folderVaultId });
    const values = (plugin: any) => [...(plugin.app.secretStorage as unknown as StrictSecretStorage).values.values()].filter(value => value !== '');
    const pair = (fake: any, plugin: any) => startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);

    it('H: a save that does not keep the pairing restores the identity, the marker, the session, the settings and the secrets', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl);
      plugin.stopped = true;
      plugin.saveSettings = vi.fn(async () => ({ paired: false }));
      const before = snapshot(plugin);
      await pair(fake, plugin);
      expect(values(plugin)).toEqual([]);
      expect(snapshot(plugin)).toBe(before);
      expect(plugin.session.localMarker).toBe('');
      expect(plugin.stopped).toBe(true);
      expect(plugin.pairingChanged).not.toHaveBeenCalledWith(true);
    });

    it('H: a floor write that fails before the claim leaves nothing claimed and no secrets', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl);
      idb.failWrite = new Error('disk full');
      const before = snapshot(plugin);
      await pair(fake, plugin);
      expect(values(plugin)).toEqual([]);
      expect(snapshot(plugin)).toBe(before);
      expect(plugin.saveSettings).not.toHaveBeenCalled();
    });

    it('M2: a corrupt seen.json fails the pairing instead of counting as no floor', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl, 0, null, '{not json');
      await pair(fake, plugin);
      expect(plugin.pairingChanged).not.toHaveBeenCalledWith(true);
      expect(values(plugin)).toEqual([]);
    });

    it('M2: a string generation in seen.json fails the pairing', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl, 0, null, JSON.stringify({ checkpoint: { gen: '9', digest: 'x', v: 1 } }));
      await pair(fake, plugin);
      expect(plugin.pairingChanged).not.toHaveBeenCalledWith(true);
      expect(values(plugin)).toEqual([]);
    });

    it('L: an equal generation with a different digest is refused as a fork, with a notice, and nothing is written', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl, 0, null, JSON.stringify({ checkpoint: { gen: 2, digest: D(8), v: 1 } }));
      await pair(fake, plugin);
      expect(plugin.pairingChanged).not.toHaveBeenCalledWith(true);
      expect(values(plugin)).toEqual([]);
      expect(shownText().some(text => /different checkpoint/.test(text))).toBe(true);
    });

    it('L: after a fresh pairing the folder vault id is set, so the recovery action can arm for it', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: FIXED }), { plugin, idb } = fakePlugin(fake.requestUrl);
      expect(plugin.folderVaultId).toBe('');
      await pair(fake, plugin);
      expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
      expect(plugin.folderVaultId).toBe(plugin.settings.vaultId);
      expect(plugin.folderVaultId).not.toBe('');
    });

    // Guard: a copy pairs for real through the pairing flow: it claims, saves, and keeps the other device's floor.
    it('a copy really pairs: it claims the folder and its save is called with the new identity', async () => {
      notices.length = 0;
      const fake = await fakeSlatio({ bound: FIXED }), disk = { deviceMarkers: ['d'.repeat(32)] };
      const { plugin, idb } = fakePlugin(fake.requestUrl, 0, disk, JSON.stringify({ checkpoint: { gen: 9, digest: D(4), v: 1 } }));
      await pair(fake, plugin);
      expect(plugin.pairingChanged).toHaveBeenCalledWith(true);
      expect(plugin.session).toMatchObject({ claimed: true, owned: true });
      expect(plugin.saveSettings).toHaveBeenCalled();
      expect(plugin.settings.couchUrl).not.toBe('');
    });
  });
});

describe('confirm dialog failures are never silent', () => {
  beforeEach(() => { auto = true; clickable.clear(); openModals.length = 0; modalTitles.length = 0; });
  // Only the confirm dialog throws on open; the failure dialog (a Pairing title) opens normally.
  class ConfirmCannotOpen extends FakeModal { open() { openModals.push(this); (this as any).onOpen?.(); if (this.titleEl.text.startsWith('Pair this vault')) throw new Error('cannot open'); } }

  it('a confirm dialog that throws on open shows Pairing failed with a redacted message', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl);
    await startPairing(plugin, fake.link, { ...ob, Modal: ConfirmCannotOpen, requestUrl: fake.requestUrl } as unknown as typeof ob);
    expect(modalTitles).toContain('Pairing failed');
    expect(plugin.lastPairingError).toMatch(/^Pairing failed/);
    expect(plugin.lastPairingError).not.toContain(fake.link);
    expect(plugin.lastPairingError).not.toMatch(/[A-Za-z0-9_-]{43}/);
  });

  it('pressing Cancel on the confirm dialog stays silent', async () => {
    const fake = await fakeSlatio({ bound: FIXED }), { plugin } = fakePlugin(fake.requestUrl);
    auto = false;
    const run = startPairing(plugin, fake.link, { ...ob, requestUrl: fake.requestUrl } as typeof ob);
    for (let i = 0; i < 100 && !clickable.has('Pair'); i++) await new Promise(resolve => setTimeout(resolve, 0));
    clickable.get('Cancel')!();
    await run;
    expect(modalTitles.filter(title => title.startsWith('Pairing'))).toEqual([]);
    expect(plugin.lastPairingError).toBeUndefined();
  });
});

