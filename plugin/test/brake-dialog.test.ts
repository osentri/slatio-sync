import { describe, expect, it } from 'vitest';
import { brakeModel, renderBrake } from '../src/brake-dialog.js';
import type { PanelNode } from '../src/sync-panel.js';
import type { BrakeHold } from '../src/status.js';

/** Records what the dialog builds: tags, classes, attributes, text and click handlers. */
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
}

/** Every node in document order. */
function all(node: FakeNode): FakeNode[] {
  return node.children.flatMap(child => [child, ...all(child)]);
}
const texts = (node: FakeNode): string[] => all(node).map(n => n.text).filter(Boolean);

const scan = (patch: Partial<BrakeHold> & Pick<BrakeHold, 'paths'>): BrakeHold => ({ source: 'scan', deleted: 0, edited: 0, added: 0, canSend: true, ...patch });
const paths = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix}/${i + 1}.md`);

describe('brakeModel', () => {
  it('opens nothing for an empty pull brake', () => {
    expect(brakeModel({ source: 'pull', paths: { deleted: [], edited: [], added: [] }, keys: [] })).toBeNull();
  });

  it('pull brake: other devices title, counts Changed and Deleted, every path listed, Apply help', () => {
    const view = brakeModel({ source: 'pull', deleted: 2, edited: 6, paths: { deleted: paths('Gone', 2), edited: paths('Edit', 6), added: [] }, keys: [] });
    expect(view?.mode).toBe('pull');
    expect(view?.title).toBe('Many changes from your other devices');
    expect(view?.lead).toBe('Your other devices changed or deleted 8 notes at once. Slatio paused before applying them here.');
    expect(view?.counts).toEqual([{ label: 'Changed', value: 6 }, { label: 'Deleted', value: 2 }]);
    expect(view?.listed).toHaveLength(8);
    expect(view?.listed[2]).toEqual({ label: 'Changed', path: 'Edit/1.md' });
    expect(view?.canSend).toBe(false);
    expect(view?.help).toBe('Apply changes updates this vault to match. Not now keeps your notes as they are; sync from your other devices stays paused.');
  });

  it('opens nothing for a zero-count scan brake', () => {
    expect(brakeModel(scan({ paths: { deleted: [], edited: [], added: [] } }))).toBeNull();
  });

  it('delete brake: counts the notes, says other notes keep syncing', () => {
    const view = brakeModel(scan({ deleted: 3, paths: { deleted: paths('Old', 3), edited: [], added: [] } }));
    expect(view?.title).toBe('Large change paused');
    expect(view?.lead).toBe('Something on this device changed 3 notes at once. Slatio paused so a mistake cannot spread to your other devices.');
    expect(view?.counts).toEqual([{ label: 'Deleted', value: 3 }, { label: 'Edited', value: 0 }, { label: 'New', value: 0 }]);
    expect(view?.help).toBe('Send changes applies them to every device. Restore from Slatio puts back the server copy and moves your local versions to .trash. Not now keeps them on this device.');
  });

  it('mass-edit brake: offers the same two choices and no Rescan instruction', () => {
    const view = brakeModel(scan({ edited: 12, added: 2, paths: { deleted: [], edited: paths('Edit', 12), added: paths('New', 2) } }));
    expect(view?.lead).toContain('changed 14 notes at once');
    expect(view?.help).toBe('Send changes applies them to every device. Restore from Slatio puts back the server copy and moves your local versions to .trash. Not now keeps them on this device.');
    expect(view?.help).not.toMatch(/Rescan/);
  });

  it('without canSend the help names only Not now, and the dialog offers no Send button', () => {
    const view = brakeModel(scan({ canSend: false, deleted: 1, paths: { deleted: ['a.md'], edited: [], added: [] } }));
    expect(view?.canSend).toBe(false);
    expect(view?.help).toBe('Not now keeps them on this device.');
  });

  it('shows the changed-list line only after a Send press found new held paths', () => {
    expect(brakeModel(scan({ deleted: 1, paths: { deleted: ['a.md'], edited: [], added: [] } }))?.notice).toBe('');
    expect(brakeModel(scan({ changed: true, deleted: 1, paths: { deleted: ['a.md'], edited: [], added: [] } }))?.notice).toBe('The list changed. Check it again.');
  });

  it('uses the singular for one note', () => {
    expect(brakeModel(scan({ added: 1, paths: { deleted: [], edited: [], added: paths('New', 1) } }))?.lead).toContain('changed 1 note at once');
  });

  it('lists every held path, each marked, in order', () => {
    const view = brakeModel(scan({ deleted: 2, added: 5, paths: { deleted: paths('Gone', 2), edited: [], added: paths('New', 5) } }));
    expect(view?.listed).toHaveLength(7);
    expect(view?.listed[0]).toEqual({ label: 'Deleted', path: 'Gone/1.md' });
    expect(view?.listed[2]).toEqual({ label: 'New', path: 'New/1.md' });
    expect(view?.listed[6]).toEqual({ label: 'New', path: 'New/5.md' });
  });
});

describe('renderBrake', () => {
  const render = (brake: BrakeHold, onClose = () => undefined, onSend = () => undefined, onRestore = () => undefined) => {
    const root = new FakeNode();
    const view = brakeModel(brake);
    if (!view) throw new Error('no view');
    renderBrake(root, view, onClose, onSend, onRestore);
    return root;
  };

  it('renders the title, lead, three counts and a collapsed list', () => {
    const root = render(scan({ deleted: 1, edited: 0, added: 0, paths: { deleted: ['Gone.md'], edited: [], added: [] } }));
    const out = texts(root);
    expect(out).toContain('Large change paused');
    expect(all(root).find(n => n.tag === 'h2')?.text).toBe('Large change paused');
    const toggle = all(root).find(n => n.classes.has('slatio-brake-toggle'));
    expect(toggle?.tag).toBe('button');
    expect(toggle?.text).toBe('Show list');
    expect(all(root).some(n => n.tag === 'details' || n.tag === 'summary')).toBe(false);
    expect(out).toEqual(expect.arrayContaining(['deleted', 'edited', 'new']));
    expect(out).not.toContain('Gone.md');
    expect(all(root).find(n => n.classes.has('slatio-btn') && n.text === 'Not now')?.classes.has('slatio-plain')).toBe(true);
    toggle?.listeners[0]?.();
    expect(toggle?.text).toBe('Hide list');
    expect(texts(root)).toContain('Gone.md');
    toggle?.listeners[0]?.();
    expect(toggle?.text).toBe('Show list');
    expect(texts(root)).not.toContain('Gone.md');
  });

  it('shows at most 5 sample paths plus "and N more" once the list is opened, in every dialog kind', () => {
    const open = (root: FakeNode) => all(root).find(n => n.classes.has('slatio-brake-toggle'))?.listeners[0]?.();
    const scanRoot = render(scan({ deleted: 10, edited: 10, added: 10, paths: { deleted: paths('Gone', 10), edited: paths('Edit', 10), added: paths('New', 10) } }));
    open(scanRoot);
    expect(all(scanRoot).filter(n => n.classes.has('slatio-path'))).toHaveLength(5);
    expect(texts(scanRoot)).toContain('and 25 more');
    const pullRoot = new FakeNode();
    renderBrake(pullRoot, brakeModel({ source: 'pull', deleted: 10, edited: 20, paths: { deleted: paths('Gone', 10), edited: paths('Edit', 20), added: [] }, keys: [] })!, () => undefined, () => undefined, () => undefined);
    open(pullRoot);
    expect(all(pullRoot).filter(n => n.classes.has('slatio-path'))).toHaveLength(5);
    expect(texts(pullRoot)).toContain('and 25 more');
    const few = render(scan({ deleted: 2, paths: { deleted: paths('Gone', 2), edited: [], added: [] } }));
    open(few);
    expect(texts(few).some(t => t.includes('more'))).toBe(false);
  });

  it('has "Not now", "Restore from Slatio" and "Send changes", none primary; each button runs its own callback', () => {
    let closed = 0;
    let sent = 0;
    let restored = 0;
    const root = render(scan({ deleted: 1, paths: { deleted: ['a.md'], edited: [], added: [] } }), () => { closed += 1; }, () => { sent += 1; }, () => { restored += 1; });
    const buttons = all(root).filter(n => n.tag === 'button' && !n.classes.has('slatio-brake-toggle'));
    expect(buttons.map(b => b.text)).toEqual(['Not now', 'Restore from Slatio', 'Send changes']);
    expect(buttons.some(b => b.classes.has('mod-cta'))).toBe(false);
    buttons[0]!.listeners.forEach(listener => listener());
    expect(closed).toBe(1);
    buttons[1]!.listeners.forEach(listener => listener());
    expect(restored).toBe(1);
    buttons[2]!.listeners.forEach(listener => listener());
    expect(sent).toBe(1);
  });

  it('has only "Not now" when canSend is false', () => {
    const root = render(scan({ canSend: false, deleted: 1, paths: { deleted: ['a.md'], edited: [], added: [] } }));
    expect(all(root).filter(n => n.tag === 'button' && !n.classes.has('slatio-brake-toggle')).map(b => b.text)).toEqual(['Not now']);
  });

  it('renders Restore from Slatio only when canSend is true', () => {
    const held = { deleted: 2, paths: { deleted: ['a.md', 'b.md'], edited: [], added: [] } };
    expect(texts(render(scan({ ...held, canSend: false }))).join(' | ')).not.toMatch(/Restore from Slatio/);
    expect(texts(render(scan(held))).join(' | ')).toMatch(/Restore from Slatio/);
  });

  it('uses the shared help line for an edit brake', () => {
    const root = render(scan({ edited: 20, paths: { deleted: [], edited: paths('E', 20), added: [] } }));
    expect(texts(root)).toContain('Send changes applies them to every device. Restore from Slatio puts back the server copy and moves your local versions to .trash. Not now keeps them on this device.');
  });
});

describe('renderBrake for a pull brake', () => {
  it('offers Not now and Apply changes, neither primary, and Apply calls onSend', () => {
    const root = new FakeNode();
    const view = brakeModel({ source: 'pull', deleted: 21, edited: 0, paths: { deleted: paths('Gone', 21), edited: [], added: [] }, keys: [] });
    let applied = 0;
    renderBrake(root, view!, () => undefined, () => { applied++; }, () => { throw new Error('no restore for a pull brake'); });
    const buttons = all(root).filter(n => n.tag === 'button' && !n.classes.has('slatio-brake-toggle'));
    expect(buttons.map(n => n.text)).toEqual(['Not now', 'Apply changes']);
    expect(buttons.every(n => !n.classes.has('mod-cta'))).toBe(true);
    buttons[1]!.listeners.forEach(listener => listener());
    expect(applied).toBe(1);
  });

  it('shows the list-changed notice after a stale Apply', () => {
    const root = new FakeNode();
    const view = brakeModel({ source: 'pull', deleted: 21, edited: 0, paths: { deleted: paths('Gone', 21), edited: [], added: [] }, keys: [], changed: true });
    renderBrake(root, view!, () => undefined, () => undefined, () => undefined);
    expect(texts(root)).toContain('The list changed. Check it again.');
  });
});
