import { describe, expect, it, vi } from 'vitest';
import * as obsidian from 'obsidian';
import type { SettingDefinitionItem, SettingDefinitionRender } from 'obsidian';
import { SyncSettingsTab } from '../src/settings-tab.js';
import type SlatioSyncPlugin from '../src/main.js';

// A fake element that accepts any call or property access, so the header row can draw without a DOM.
vi.mock('obsidian', async importOriginal => {
  const stub = await importOriginal<Record<string, unknown>>();
  type Chain = ((...args: unknown[]) => Chain) & { [key: string]: Chain };
  const chain: Chain = new Proxy((() => chain) as unknown as Chain, { get: () => chain, apply: () => chain });
  class PluginSettingTab {
    containerEl = {};
    constructor(public app: unknown, public plugin: unknown) {}
    update(): void { /* redraw is not under test */ }
    hide(): void { /* base has nothing to release */ }
  }
  class Setting {
    constructor() { return chain as unknown as Setting; }
  }
  return { ...stub, PluginSettingTab, Setting };
});

const snapshot = { state: 'off', restoreReason: null } as const;

function fakePlugin(paired: boolean) {
  const subs: Array<() => void> = [];
  let removed = 0;
  const plugin = {
    app: {},
    settings: { vaultId: paired ? 'v' : '', couchUrl: paired ? 'https://db' : '', deviceName: 'Laptop', statusLocation: 'both', logLevel: 'info' },
    secrets: { get: () => (paired ? 'x' : null), has: () => paired, set: () => ({ ok: true }) },
    session: { paired },
    folderVaultId: '',
    replaceKeys: { armed: true, vaultId: '' },
    status: {
      get: () => snapshot,
      subscribe: (fn: () => void) => { subs.push(fn); return () => { removed++; }; },
    },
  };
  return { plugin, subs, removed: () => removed };
}

function tabFor(paired: boolean) {
  const fake = fakePlugin(paired);
  const tab = new SyncSettingsTab({} as never, fake.plugin as unknown as SlatioSyncPlugin);
  return { tab, ...fake };
}

/** Every name in the definitions, including items inside groups and pages. */
function names(items: SettingDefinitionItem[]): string[] {
  return items.flatMap(item => {
    const own = 'name' in item && typeof item.name === 'string' ? [item.name] : [];
    const heading = 'heading' in item && item.heading ? [item.heading] : [];
    const inner = 'items' in item && item.items ? names(item.items) : [];
    return [...own, ...heading, ...inner];
  });
}

describe('SyncSettingsTab definitions', () => {
  it('lists the pairing link, diagnostics and the Advanced page when unpaired', () => {
    const { tab } = tabFor(false);
    const all = names(tab.getSettingDefinitions());
    expect(all).toEqual(expect.arrayContaining(['Pairing link', 'Diagnostics', 'Log level', 'Logs', 'Advanced', 'Vault binding']));
    expect(all).not.toContain('Recovery');
    expect(all).not.toContain('Trust memory');
  });

  it('lists the device name, pairing and recovery when paired, without the Advanced page', () => {
    const { tab } = tabFor(true);
    const all = names(tab.getSettingDefinitions());
    expect(all).toEqual(expect.arrayContaining(['Device name', 'Pairing', 'Recovery', 'Trust memory', 'Unfinished restore']));
    expect(all).not.toContain('Advanced');
  });

  it('does not subscribe to status while reading the definitions', () => {
    const { tab, subs } = tabFor(true);
    tab.getSettingDefinitions();
    expect(subs).toHaveLength(0);
  });

  it('unsubscribes from status when the header row is cleaned up', () => {
    const { tab, subs, removed } = tabFor(true);
    const header = tab.getSettingDefinitions()[0] as SettingDefinitionRender;
    const cleanup = header.render(new obsidian.Setting({} as HTMLElement), {} as never) as () => void;
    expect(subs).toHaveLength(1);
    cleanup();
    expect(removed()).toBe(1);
  });

  it('keeps the newer header row redrawing when the older header row is cleaned up', () => {
    const { tab, subs, removed } = tabFor(true);
    const draw = vi.spyOn(tab as unknown as { drawTop: (...args: unknown[]) => void }, 'drawTop').mockImplementation(() => {});
    const header = tab.getSettingDefinitions()[0] as SettingDefinitionRender;
    const first = { settingEl: { empty: vi.fn(), addClass: vi.fn() } };
    const second = { settingEl: { empty: vi.fn(), addClass: vi.fn() } };
    const cleanupFirst = header.render(first as never, {} as never) as () => void;
    header.render(second as never, {} as never);
    cleanupFirst();
    expect(removed()).toBe(1); // only the first row's subscription, removed by the second render
    draw.mockClear();
    expect(subs).toHaveLength(2);
    subs[1]?.();
    expect(draw.mock.calls[0]?.[0]).toBe(second.settingEl);
  });

  it('disarms the replace-keys override on hide', () => {
    const { tab, plugin } = tabFor(false);
    tab.hide();
    expect(plugin.replaceKeys.armed).toBe(false);
  });
});
