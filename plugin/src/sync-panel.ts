import { statusView, type StatusView } from './status-chip.js';
import type { MessageRow } from './notices.js';
import { ago, restoreNote, statusLine, type KeptEntry, type StatusSnapshot } from './status.js';

export type PanelAction = 'review' | 'openCopy' | 'dismissKept' | 'dismissMessage' | 'openSettings' | 'syncNow' | 'pair' | 'close';
export interface PanelButton { action: PanelAction; label: string; primary: boolean; disabled: boolean; path?: string; id?: string }
export interface PanelNeed { text: string; button: PanelButton | null }
export interface PanelModel {
  view: StatusView;
  title: string;
  detail: string;
  needs: PanelNeed[];
  kept: KeptEntry[];
  messages: MessageRow[];
  notes: string[];
  details: Array<[string, string]>;
  footer: PanelButton[];
}

/** The part of the Obsidian element API the panel uses. Tests pass a fake; the modal passes the real element. */
export interface PanelNode {
  createEl(tag: string, info?: { cls?: string; text?: string }): PanelNode;
  addClass(cls: string): void;
  setAttr(name: string, value: string): void;
  setText(text: string): void;
  empty(): void;
  addEventListener(type: 'click', listener: () => void): void;
}
export type PanelIcon = (parent: PanelNode, name: string) => void;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What the panel shows for a snapshot: pure, so each state is testable without a DOM. */
export function panelModel(s: StatusSnapshot, now: number): PanelModel {
  const { title, detail } = statusLine(s, now);
  const needs: PanelNeed[] = [];
  const brake = s.brake;
  if (s.state === 'attention' && brake?.source === 'scan') {
    const held = (brake.deleted ?? 0) + (brake.edited ?? 0) + (brake.added ?? 0);
    needs.push({ text: `Large change paused. ${plural(held, 'change is', 'changes are')} held.`, button: { action: 'review', label: 'Review', primary: false, disabled: false } });
  } else if (s.state === 'attention' && brake?.source === 'pull') {
    const changed = (brake.deleted ?? 0) + (brake.edited ?? 0);
    needs.push({ text: `${changed} changes from your other devices are paused.`, button: { action: 'review', label: 'Review', primary: false, disabled: false } });
  }
  if (s.state === 'stopped') {
    needs.push({ text: restoreNote(s) ?? `Sync stopped: ${s.stoppedReason}.`, button: { action: 'openSettings', label: 'Open settings', primary: false, disabled: false } });
  }
  // A message with a code the user must act on (action_needed) also appears under Needs you.
  for (const message of s.messages) if (message.needsYou) needs.push({ text: message.title, button: { action: 'dismissMessage', label: 'Dismiss', primary: false, disabled: false, id: message.id } });
  const settings: PanelButton = { action: 'openSettings', label: 'Open settings', primary: false, disabled: false };
  // Sync now is the only primary action, and it is not primary while attention or stopped needs the user first.
  const footer: PanelButton[] = s.state === 'off'
    ? [{ action: 'pair', label: 'Pair with Slatio…', primary: true, disabled: false }]
    : [settings, { action: 'syncNow', label: s.state === 'syncing' ? 'Syncing…' : 'Sync now', primary: s.state !== 'attention' && s.state !== 'stopped', disabled: s.state === 'syncing' }];
  const details: Array<[string, string]> = !s.paired ? [] : [
    ['Vault', s.vault],
    ['Server', s.host],
    ['This device', s.device],
    ['Last pull', ago(s.lastPullAt, now)],
    ['Last push', ago(s.lastPushAt, now)],
    ['Waiting to send', String(s.pendingCount)],
  ];
  return { view: statusView(s.state), title, detail, needs, kept: s.kept, messages: s.messages, notes: s.notes, details, footer };
}

/** Equal keys mean the panel would draw the same thing, so a redraw can be skipped. */
export function panelKey(s: StatusSnapshot, now: number): string {
  return JSON.stringify(panelModel(s, now));
}

function button(parent: PanelNode, b: PanelButton, onAction: (button: PanelButton) => void, plain = false): void {
  const el = parent.createEl('button', { cls: b.primary ? 'slatio-btn mod-cta' : plain ? 'slatio-btn slatio-plain' : 'slatio-btn', text: b.label });
  el.setAttr('type', 'button');
  el.setAttr('data-action', b.action);
  if (b.path !== undefined) el.setAttr('data-path', b.path);
  if (b.id !== undefined) el.setAttr('data-id', b.id);
  if (b.disabled) el.setAttr('disabled', '');
  el.addEventListener('click', () => onAction(b));
}

/** Draws the panel into `root` in reading order: header, status, needs, kept, notes, details, footer. */
export function renderPanel(root: PanelNode, s: StatusSnapshot, now: number, onAction: (button: PanelButton) => void, icon: PanelIcon): void {
  const m = panelModel(s, now);
  root.empty();
  const head = root.createEl('div', { cls: 'slatio-panel-head' });
  head.createEl('h2', { text: 'Slatio' });
  const badge = head.createEl('span', { cls: 'slatio-badge' });
  badge.setAttr('aria-label', m.view.label);
  badge.setAttr('data-state', m.view.state);
  badge.setAttr('data-role', m.view.role);
  badge.setAttr('data-spin', String(m.view.spin));
  icon(badge.createEl('span', { cls: 'slatio-glyph' }), m.view.glyph);
  badge.createEl('span', { cls: 'slatio-word', text: m.view.word });
  const close = head.createEl('button', { cls: 'slatio-btn slatio-plain slatio-close', text: '×' });
  close.setAttr('type', 'button');
  close.setAttr('aria-label', 'Close');
  close.setAttr('data-action', 'close');
  close.addEventListener('click', () => onAction({ action: 'close', label: 'Close', primary: false, disabled: false }));

  const status = root.createEl('div', { cls: 'slatio-status' });
  status.createEl('div', { cls: 'slatio-status-title', text: m.title });
  if (m.detail) status.createEl('div', { cls: 'slatio-status-detail', text: m.detail });

  for (const need of m.needs) {
    const row = root.createEl('div', { cls: s.state === 'stopped' ? 'slatio-row slatio-need slatio-need-stop' : 'slatio-row slatio-need' });
    row.createEl('div', { cls: 'slatio-row-main', text: need.text });
    if (need.button) button(row, need.button, onAction);
  }

  if (m.kept.length > 0) {
    const heading = root.createEl('div', { cls: 'slatio-section' });
    heading.createEl('span', { text: 'Kept both versions' });
    heading.createEl('span', { cls: 'slatio-count', text: String(m.kept.length) });
    for (const entry of m.kept) {
      const row = root.createEl('div', { cls: 'slatio-row' });
      const main = row.createEl('div', { cls: 'slatio-row-main' });
      main.createEl('div', { cls: 'slatio-path', text: entry.copyPath });
      main.createEl('div', { cls: 'slatio-muted', text: 'Edited on two devices' });
      button(row, { action: 'openCopy', label: 'Open copy', primary: false, disabled: false, path: entry.copyPath }, onAction);
    }
    button(root, { action: 'dismissKept', label: 'Dismiss all', primary: false, disabled: false }, onAction);
  }

  if (m.messages.length > 0) {
    const heading = root.createEl('div', { cls: 'slatio-section' });
    heading.createEl('span', { text: 'Messages' });
    if (m.messages.every(message => message.type !== 'local')) heading.createEl('span', { cls: 'slatio-muted', text: 'from Slatio' });
    for (const message of m.messages) {
      const row = root.createEl('div', { cls: 'slatio-row' });
      const main = row.createEl('div', { cls: 'slatio-row-main' });
      main.createEl('div', { text: message.title });
      main.createEl('div', { cls: 'slatio-muted', text: message.sub });
      if (message.dismissible !== false) button(row, { action: 'dismissMessage', label: 'Dismiss', primary: false, disabled: false, id: message.id }, onAction);
    }
  }

  for (const note of m.notes) root.createEl('div', { cls: 'slatio-muted slatio-note', text: note });

  if (m.details.length > 0) {
    const list = root.createEl('dl', { cls: 'slatio-details slatio-kv' });
    for (const [label, value] of m.details) {
      list.createEl('dt', { text: label });
      list.createEl('dd', { text: value });
    }
  }

  const footer = root.createEl('div', { cls: 'slatio-footer' });
  for (const b of m.footer) button(footer, b, onAction, b.action === 'openSettings');
}
