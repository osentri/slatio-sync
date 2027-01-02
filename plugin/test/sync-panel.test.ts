import { describe, expect, it } from 'vitest';
import { panelModel, renderPanel, type PanelButton, type PanelNode } from '../src/sync-panel.js';
import { deriveState, emptyStatus, type StatusData, type StatusSnapshot } from '../src/status.js';

const NOW = 1_000_000_000;
function snap(patch: Partial<StatusData> = {}): StatusSnapshot {
  const data: StatusData = { ...emptyStatus(), paired: true, ready: true, vault: 'obsidian-vault', host: 'slatio.example.com', device: 'MacBook', lastPullAt: NOW - 120_000, lastPushAt: NOW - 30_000, ...patch };
  return { ...data, state: deriveState({ ...data, now: NOW }) };
}

/** Records what the panel builds: tags, classes, attributes, text and click handlers. */
class FakeNode implements PanelNode {
  readonly children: FakeNode[] = [];
  readonly attrs = new Map<string, string>();
  readonly classes = new Set<string>();
  readonly listeners: Array<() => void> = [];
  text = '';
  constructor(readonly tag = 'div') {}
  createDiv(info: { cls?: string; text?: string } = {}): FakeNode { return this.createEl('div', info); }
  createSpan(info: { cls?: string; text?: string } = {}): FakeNode { return this.createEl('span', info); }
  createEl(tag: string, info: { cls?: string; text?: string } = {}): FakeNode {
    const node = new FakeNode(tag);
    for (const cls of (info.cls ?? '').split(' ').filter(Boolean)) node.classes.add(cls);
    node.text = info.text ?? '';
    this.children.push(node);
    return node;
  }
  addClass(cls: string): void { this.classes.add(cls); }
  setAttr(name: string, value: string): void { this.attrs.set(name, value); }
  setText(text: string): void { this.text = text; }
  empty(): void { this.children.length = 0; this.text = ''; }
  addEventListener(_type: 'click', listener: () => void): void { this.listeners.push(listener); }
  all(): FakeNode[] { return this.children.flatMap(child => [child, ...child.all()]); }
}

const icon = (parent: PanelNode, name: string): void => parent.addClass(`icon-${name}`);
function render(s: StatusSnapshot, onAction: (button: PanelButton) => void = () => undefined): FakeNode {
  const root = new FakeNode();
  renderPanel(root, s, NOW, onAction, icon);
  return root;
}
const buttons = (root: FakeNode): FakeNode[] => root.all().filter(node => node.tag === 'button');
const actions = (root: FakeNode): Array<string | undefined> => buttons(root).map(node => node.attrs.get('data-action'));
const primaries = (root: FakeNode): Array<string | undefined> => buttons(root).filter(node => node.classes.has('mod-cta')).map(node => node.attrs.get('data-action'));
const byAction = (root: FakeNode, action: string): FakeNode => buttons(root).find(node => node.attrs.get('data-action') === action)!;
const scanBrake = { source: 'scan' as const, deleted: 1, edited: 1, added: 1, paths: { deleted: ['x'], edited: ['y'], added: ['z'] } };
const kept = [{ path: 'daily/2026-11-24.md', copyPath: 'daily/2026-11-24 (conflict, phone, 1).md', at: NOW }];

describe('panelModel', () => {
  it('off shows only Pair with Slatio, with no details', () => {
    const model = panelModel(snap({ paired: false }), NOW);
    expect(model.footer).toEqual([{ action: 'pair', label: 'Pair with Slatio', primary: true, disabled: false }]);
    expect(model.details).toEqual([]);
  });

  it('synced has Sync now as the only primary and the six details', () => {
    const model = panelModel(snap(), NOW);
    expect(model.footer.map(button => [button.action, button.primary])).toEqual([['openSettings', false], ['syncNow', true]]);
    expect(model.details.map(([label]) => label)).toEqual(['Vault', 'Server', 'This device', 'Last pull', 'Last push', 'Waiting to send']);
    expect(model.details[3]).toEqual(['Last pull', '2 min ago']);
    expect(model.needs).toEqual([]);
  });

  it('syncing disables Sync now and relabels it', () => {
    const sync = panelModel(snap({ syncingNow: true }), NOW).footer[1]!;
    expect(sync).toEqual({ action: 'syncNow', label: 'Syncing…', primary: true, disabled: true });
  });

  it('attention is not primary-styled', () => {
    const model = panelModel(snap({ brake: scanBrake }), NOW);
    expect(model.footer[1]!.primary).toBe(false);
  });

  it('scan brake offers Review with the held count', () => {
    const [need] = panelModel(snap({ brake: scanBrake }), NOW).needs;
    expect(need).toEqual({ text: 'Large change paused. 3 changes are held.', button: { action: 'review', label: 'Review', primary: false, disabled: false } });
  });

  it('pull brake counts its changes and offers Review', () => {
    const [need] = panelModel(snap({ brake: { source: 'pull', deleted: 21, edited: 4, paths: { deleted: [], edited: [], added: [] }, keys: [] } }), NOW).needs;
    expect(need).toEqual({ text: '25 changes from your other devices are paused.', button: { action: 'review', label: 'Review', primary: false, disabled: false } });
  });

  it('stopped offers Open settings for the reason', () => {
    const model = panelModel(snap({ trustReason: 'checkpoint', stoppedReason: 'integrity check failed' }), NOW);
    expect(model.needs).toEqual([{ text: 'Sync stopped: integrity check failed.', button: { action: 'openSettings', label: 'Open settings', primary: false, disabled: false } }]);
    expect(model.footer[1]!.primary).toBe(false);
  });

  it('passes kept versions and panel notes through', () => {
    const model = panelModel(snap({ kept, notes: ['Skipped 2 large files'] }), NOW);
    expect(model.kept).toEqual(kept);
    expect(model.notes).toEqual(['Skipped 2 large files']);
  });

  it('shows the unlisted own-write warning as a plain Messages row', () => {
    const warning = { id: 'own-write-unlisted', type: 'local', title: 'Slatio Sync saw a change it did not make.', sub: 'Open Sync status.', needsYou: false, dismissible: false };
    const model = panelModel(snap({ messages: [warning] as never }), NOW);
    expect(model.messages).toEqual([warning]);
  });
});

describe('renderPanel', () => {
  it('renders local status messages without a server dismiss action', () => {
    const warning = { id: 'own-write-unlisted', type: 'local', title: 'Slatio Sync saw a change it did not make.', sub: 'Open Sync status.', needsYou: false, dismissible: false };
    const root = render(snap({ messages: [warning] as never }));
    expect(root.all().some(node => node.text === 'Messages')).toBe(true);
    expect(root.all().some(node => node.text === warning.title)).toBe(true);
    expect(actions(root)).not.toContain('dismissMessage');
  });
  it('off renders only the Pair button', () => {
    const root = render(snap({ paired: false }));
    expect(actions(root)).toEqual(['pair']);
    expect(primaries(root)).toEqual(['pair']);
  });

  it('synced renders Open settings and Sync now, with one primary', () => {
    const root = render(snap());
    expect(actions(root)).toEqual(['openSettings', 'syncNow']);
    expect(primaries(root)).toEqual(['syncNow']);
    expect(root.all().find(node => node.classes.has('slatio-badge'))!.attrs.get('data-state')).toBe('synced');
  });

  it('draws no close button of its own, and Open settings is plain', () => {
    const root = render(snap());
    expect(actions(root)).not.toContain('close');
    expect(byAction(root, 'openSettings').classes.has('slatio-plain')).toBe(true);
    expect(byAction(root, 'openSettings').classes.has('mod-cta')).toBe(false);
  });

  it('keeps Sync now enabled while only another device uploads, and shows the waiting row', () => {
    const root = render(snap({ othersPending: 12 }));
    const sync = byAction(root, 'syncNow');
    expect(sync.text).toBe('Sync now');
    expect(sync.attrs.has('disabled')).toBe(false);
    const model = panelModel(snap({ othersPending: 12 }), NOW);
    expect(model.details).toContainEqual(['Waiting on other devices', '12']);
    expect(panelModel(snap(), NOW).details.map(row => row[0])).not.toContain('Waiting on other devices');
  });

  it('lists up to five unlisted items and says how to sync them', () => {
    const paths = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md', 'f.md', 'g.md'];
    const shown = render(snap({ unlisted: paths })).all().map(node => node.text);
    for (const text of ['Not synced', '7', 'a.md', 'e.md', 'and 2 more', 'Obsidian does not list these items. Reload Obsidian to sync them.']) expect(shown).toContain(text);
    expect(shown).not.toContain('f.md');
    expect(render(snap()).all().map(node => node.text)).not.toContain('Not synced');
  });

  it('syncing shows a disabled Syncing button', () => {
    const sync = byAction(render(snap({ syncingNow: true })), 'syncNow');
    expect(sync.text).toBe('Syncing…');
    expect(sync.attrs.has('disabled')).toBe(true);
  });

  it('attention with a scan brake renders Review and no primary button', () => {
    const root = render(snap({ brake: scanBrake }));
    expect(actions(root)).toEqual(['review', 'openSettings', 'syncNow']);
    expect(primaries(root)).toEqual([]);
  });

  it('attention with kept versions lists each copy with Open copy and Dismiss all', () => {
    const root = render(snap({ kept }));
    expect(actions(root)).toEqual(['openCopy', 'dismissKept', 'openSettings', 'syncNow']);
    expect(root.all().find(node => node.classes.has('slatio-path'))!.text).toBe(kept[0]!.copyPath);
    expect(root.all().some(node => node.text === 'Edited on two devices')).toBe(true);
  });

  it('pull brake shows its count and a Review button', () => {
    const root = render(snap({ brake: { source: 'pull', deleted: 21, edited: 4, paths: { deleted: [], edited: [], added: [] }, keys: [] } }));
    expect(root.all().some(node => node.text === '25 changes from your other devices are paused.')).toBe(true);
    expect(actions(root)).toContain('review');
  });

  it('stopped renders the stop row with Open settings', () => {
    const root = render(snap({ trustReason: 'checkpoint', stoppedReason: 'integrity check failed' }));
    expect(root.all().some(node => node.text === 'Sync stopped: integrity check failed.')).toBe(true);
    expect(actions(root)).toEqual(['openSettings', 'openSettings', 'syncNow']);
  });

  it('keeps the Messages heading with an empty line', () => {
    const root = render(snap({ kept, notes: ['Skipped 2 large files'] }));
    expect(root.all().some(node => node.text === 'No messages from Slatio.')).toBe(true);
  });

  it('reports the button that was pressed, with its copy path', () => {
    const pressed: PanelButton[] = [];
    const root = render(snap({ kept }), button => pressed.push(button));
    byAction(root, 'openCopy').listeners.forEach(listener => listener());
    byAction(root, 'dismissKept').listeners.forEach(listener => listener());
    expect(pressed.map(button => [button.action, button.path])).toEqual([['openCopy', kept[0]!.copyPath], ['dismissKept', undefined]]);
  });
});

describe('panel messages', () => {
  const message = { id: 'aebagbafaydqqcikbmga2dqpca', type: 'update_available', title: 'Slatio Sync 0.6.0 is available', sub: 'Update the plugin the way you installed it.', needsYou: false };
  const texts = (root: FakeNode): string[] => root.all().map(node => node.text).filter(Boolean);

  it('renders a Messages area with title, sub line and Dismiss', () => {
    const root = render(snap({ messages: [message] }));
    expect(texts(root)).toEqual(expect.arrayContaining(['Messages', 'from Slatio', 'Slatio Sync 0.6.0 is available', 'Update the plugin the way you installed it.']));
    const dismiss = byAction(root, 'dismissMessage');
    expect(dismiss.text).toBe('Dismiss');
    expect(dismiss.attrs.get('data-id')).toBe(message.id);
  });

  it('a Dismiss press reports the message id', () => {
    const pressed: PanelButton[] = [];
    const root = render(snap({ messages: [message] }), button => pressed.push(button));
    byAction(root, 'dismissMessage').listeners.forEach(listener => listener());
    expect(pressed.map(button => [button.action, button.id])).toEqual([['dismissMessage', message.id]]);
  });

  it('keeps the heading when there are no messages', () => {
    const root = render(snap({ messages: [] }));
    expect(texts(root)).toEqual(expect.arrayContaining(['Messages', 'No messages from Slatio.']));
    expect(actions(root)).not.toContain('dismissMessage');
  });

  it('an action_needed message also appears under Needs you', () => {
    const root = render(snap({ messages: [{ ...message, id: 'aebagbafaydqqcikbmga2dqpcb', type: 'action_needed', title: 'Renew your plan', sub: 'Open Slatio to renew.', needsYou: true }] }));
    expect(texts(root)).toContain('Renew your plan');
    expect(buttons(root).filter(node => node.attrs.get('data-action') === 'dismissMessage')).toHaveLength(2);
  });
});
