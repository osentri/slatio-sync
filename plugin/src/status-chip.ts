import { STATE_WORDS, type StatusState } from './status.js';

/** Lucide icon per state. The ribbon keeps its own refresh-cw icon and only shows the dot. */
export const STATE_GLYPH: Record<StatusState, string> = { synced: 'circle-check', syncing: 'refresh-cw', waiting: 'clock', attention: 'triangle-alert', stopped: 'octagon-x', off: 'circle-dashed' };
/** Color role per state. Waiting is neutral, so it uses the off role. */
export const STATE_ROLE: Record<StatusState, 'ok' | 'work' | 'warn' | 'err' | 'off'> = { synced: 'ok', syncing: 'work', waiting: 'off', attention: 'warn', stopped: 'err', off: 'off' };

export interface StatusView {
  state: StatusState;
  word: string;
  /** Full text for aria-label and the ribbon tooltip. */
  label: string;
  glyph: string;
  role: string;
  /** The glyph spins only while real syncing runs. */
  spin: boolean;
  /** The ribbon dot shows in the state color unless synced. */
  dot: boolean;
}

export function statusView(state: StatusState): StatusView {
  const word = STATE_WORDS[state];
  return { state, word, label: `Slatio Sync: ${word}`, glyph: STATE_GLYPH[state], role: STATE_ROLE[state], spin: state === 'syncing', dot: state !== 'synced' };
}

/** The part of the Obsidian element API the views use. Tests pass a fake. */
export interface StatusNode {
  setAttr(name: string, value: string): void;
  addClass(...classes: string[]): void;
  empty(): void;
  setText(text: string): void;
  createSpan(cls: string): StatusNode;
}
export type DrawIcon = (parent: StatusNode, name: string) => void;

/** Desktop chip: the glyph and the word, rebuilt on each change. */
export function drawChip(chip: StatusNode, view: StatusView, icon: DrawIcon): void {
  chip.addClass('slatio-chip');
  chip.empty();
  chip.setAttr('aria-label', view.label);
  chip.setAttr('data-state', view.state);
  chip.setAttr('data-role', view.role);
  chip.setAttr('data-spin', String(view.spin));
  icon(chip.createSpan('slatio-glyph'), view.glyph);
  chip.createSpan('slatio-word').setText(view.word);
}

/** Ribbon icon: the label and the dot state. The dot is drawn by CSS on the ribbon element. */
export function drawRibbon(ribbon: StatusNode, view: StatusView): void {
  ribbon.addClass('slatio-ribbon');
  ribbon.setAttr('aria-label', view.label);
  ribbon.setAttr('data-state', view.state);
  ribbon.setAttr('data-role', view.role);
  ribbon.setAttr('data-spin', String(view.spin));
  ribbon.setAttr('data-dot', String(view.dot));
}
