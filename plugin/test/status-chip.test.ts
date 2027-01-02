import { describe, expect, it } from 'vitest';
import { drawChip, drawRibbon, statusView, type StatusNode } from '../src/status-chip.js';
import { STATE_WORDS, type StatusState } from '../src/status.js';

/** A small fake of the element calls the views make. Children are kept in order. */
class FakeNode implements StatusNode {
  attrs: Record<string, string> = {};
  classes = new Set<string>();
  text = '';
  children: FakeNode[] = [];
  setAttr(name: string, value: string): void { this.attrs[name] = value; }
  addClass(...classes: string[]): void { for (const cls of classes) this.classes.add(cls); }
  empty(): void { this.children = []; this.text = ''; }
  setText(text: string): void { this.text = text; }
  createSpan(cls: string): FakeNode {
    const child = new FakeNode();
    child.addClass(...cls.split(' '));
    this.children.push(child);
    return child;
  }
}

const ALL: StatusState[] = ['synced', 'syncing', 'waiting', 'attention', 'stopped', 'off'];

describe('statusView', () => {
  it('maps each state to its word, glyph and color role', () => {
    expect(ALL.map(state => [state, statusView(state).word, statusView(state).glyph, statusView(state).role])).toEqual([
      ['synced', 'Synced', 'circle-check', 'ok'],
      ['syncing', 'Syncing', 'refresh-cw', 'work'],
      ['waiting', 'Waiting', 'clock', 'off'],
      ['attention', 'Needs you', 'triangle-alert', 'warn'],
      ['stopped', 'Stopped', 'octagon-x', 'err'],
      ['off', 'Off', 'circle-dashed', 'off'],
    ]);
  });

  it('uses the state words from status.ts', () => {
    for (const state of ALL) expect(statusView(state).word).toBe(STATE_WORDS[state]);
  });

  it('labels the full text "Slatio Sync: <Word>"', () => {
    expect(statusView('attention').label).toBe('Slatio Sync: Needs you');
  });

  it('spins only while syncing', () => {
    expect(ALL.filter(state => statusView(state).spin)).toEqual(['syncing']);
  });

  it('shows the dot on the ribbon for every state except synced', () => {
    expect(ALL.filter(state => !statusView(state).dot)).toEqual(['synced']);
  });
});

describe('drawChip', () => {
  const icons: Array<{ name: string; parent: FakeNode }> = [];
  const icon = (parent: StatusNode, name: string) => { icons.push({ name, parent: parent as FakeNode }); };

  it('draws the glyph and the word, and sets the accessible label and state hooks', () => {
    const chip = new FakeNode();
    drawChip(chip, statusView('attention'), icon);
    expect(chip.classes.has('slatio-chip')).toBe(true);
    expect(chip.attrs).toMatchObject({ 'aria-label': 'Slatio Sync: Needs you', 'data-state': 'attention', 'data-role': 'warn', 'data-spin': 'false' });
    expect(chip.children.map(child => [...child.classes])).toEqual([['slatio-glyph'], ['slatio-word']]);
    expect(chip.children[1]?.text).toBe('Needs you');
    expect(icons.at(-1)?.name).toBe('triangle-alert');
  });

  it('replaces the previous content on each update', () => {
    const chip = new FakeNode();
    drawChip(chip, statusView('synced'), icon);
    drawChip(chip, statusView('stopped'), icon);
    expect(chip.children).toHaveLength(2);
    expect(chip.children[1]?.text).toBe('Stopped');
    expect(chip.attrs['data-role']).toBe('err');
    expect(icons.at(-1)?.name).toBe('octagon-x');
  });

  it('marks the syncing chip for the spin', () => {
    const chip = new FakeNode();
    drawChip(chip, statusView('syncing'), icon);
    expect(chip.attrs['data-spin']).toBe('true');
  });
});

describe('drawRibbon', () => {
  it('sets the label and the dot state without touching the icon', () => {
    const ribbon = new FakeNode();
    drawRibbon(ribbon, statusView('waiting'));
    expect(ribbon.classes.has('slatio-ribbon')).toBe(true);
    expect(ribbon.attrs).toMatchObject({ 'aria-label': 'Slatio Sync: Waiting', 'data-state': 'waiting', 'data-role': 'off', 'data-dot': 'true', 'data-spin': 'false' });
    expect(ribbon.children).toHaveLength(0);
  });

  it('hides the dot when synced and spins only while syncing', () => {
    const ribbon = new FakeNode();
    drawRibbon(ribbon, statusView('synced'));
    expect(ribbon.attrs['data-dot']).toBe('false');
    drawRibbon(ribbon, statusView('syncing'));
    expect(ribbon.attrs['data-spin']).toBe('true');
    expect(ribbon.attrs['aria-label']).toBe('Slatio Sync: Syncing');
  });
});

describe('the true sync state in the view', () => {
  it('reads Offline when waiting on the server, else Waiting', () => {
    expect(statusView('waiting', false, { transient: true }).word).toBe('Offline');
    expect(statusView('waiting').word).toBe('Waiting');
  });

  it('counts own and other files while syncing', () => {
    const view = statusView('syncing', false, { pendingCount: 100, othersPending: 20 });
    expect([view.word, view.label]).toEqual(['Syncing 120', 'Slatio Sync: Syncing, 120 files left']);
    expect(statusView('syncing', false, { pendingCount: 1 }).label).toBe('Slatio Sync: Syncing, 1 file left');
    expect(statusView('syncing').word).toBe('Syncing');
  });

  it('shows Waiting, not Synced, while items are unlisted', () => {
    const view = statusView('synced', false, { unlisted: ['a.md'] });
    expect([view.state, view.word, view.dot]).toEqual(['waiting', 'Waiting', true]);
  });
});
