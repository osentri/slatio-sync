import { statusView, type StatusView } from './status-chip.js';
import type { MessageRow } from './notices.js';
import { ago, isChecking, isSyncingHere, restoreNote, statusLine, type KeptEntry, type StatusSnapshot } from './status.js';

export type PanelAction = 'review' | 'openCopy' | 'dismissKept' | 'dismissMessage' | 'openSettings' | 'syncNow' | 'pair';
export interface PanelButton { action: PanelAction; label: string; primary: boolean; disabled: boolean; path?: string; id?: string }
export interface PanelNeed { text: string; button: PanelButton | null }
export interface PanelModel {
  view: StatusView;
  loading: boolean;
  title: string;
  detail: string;
  needs: PanelNeed[];
  kept: KeptEntry[];
  unlisted: string[];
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
  createDiv(info?: { cls?: string; text?: string }): PanelNode;
  createSpan(info?: { cls?: string; text?: string }): PanelNode;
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
  const here = s.state === 'syncing' && isSyncingHere(s, now);
  // Sync now is the only primary action, and it is not primary while attention or stopped needs the user first.
  const footer: PanelButton[] = s.state === 'off'
    ? [{ action: 'pair', label: 'Pair with Slatio', primary: true, disabled: false }]
    : [settings, { action: 'syncNow', label: here ? 'Syncing…' : 'Sync now', primary: s.state !== 'attention' && s.state !== 'stopped', disabled: here }];
  const details: Array<[string, string]> = !s.paired ? [] : [
    ['Vault', s.vault],
    ['Server', s.host],
    ['This device', s.device],
    ['Last pull', ago(s.lastPullAt, now)],
    ['Last push', ago(s.lastPushAt, now)],
    ['Waiting to send', String(s.pendingCount)],
    ...(s.othersPending > 0 ? [['Waiting on other devices', String(s.othersPending)] as [string, string]] : []),
  ];
  return { view: statusView(s.state, isChecking(s), s), loading: isChecking(s), title, detail, needs, kept: s.kept, unlisted: s.unlisted, messages: s.messages, notes: s.notes, details, footer };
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
  const head = root.createDiv({ cls: 'slatio-panel-head' });
  head.createEl('h2', { text: 'Slatio' });
  const badge = head.createSpan({ cls: 'slatio-badge' });
  badge.setAttr('aria-label', m.view.label);
  badge.setAttr('data-state', m.view.state);
  badge.setAttr('data-role', m.view.role);
  badge.setAttr('data-spin', String(m.view.spin));
  if (m.view.glyph) icon(badge.createSpan({ cls: 'slatio-glyph' }), m.view.glyph);
  badge.createSpan({ cls: 'slatio-word', text: m.view.word });

  const status = root.createDiv({ cls: 'slatio-status' });
  status.createDiv({ cls: m.loading ? 'slatio-muted' : 'slatio-status-title', text: m.title });
  if (m.detail) status.createDiv({ cls: 'slatio-status-detail', text: m.detail });

  for (const need of m.needs) {
    const row = root.createDiv({ cls: s.state === 'stopped' ? 'slatio-row slatio-need slatio-need-stop' : 'slatio-row slatio-need' });
    row.createDiv({ cls: 'slatio-row-main', text: need.text });
    if (need.button) button(row, need.button, onAction);
  }

  if (m.unlisted.length > 0) {
    const heading = root.createDiv({ cls: 'slatio-section' });
    heading.createSpan({ text: 'Not synced' });
    heading.createSpan({ cls: 'slatio-count', text: String(m.unlisted.length) });
    for (const path of m.unlisted.slice(0, 5)) root.createDiv({ cls: 'slatio-path', text: path });
    if (m.unlisted.length > 5) root.createDiv({ cls: 'slatio-muted', text: `and ${m.unlisted.length - 5} more` });
    root.createDiv({ cls: 'slatio-muted', text: 'Obsidian does not list these items. Reload Obsidian to sync them.' });
  }

  if (m.kept.length > 0) {
    const heading = root.createDiv({ cls: 'slatio-section' });
    heading.createSpan({ text: 'Kept both versions' });
    heading.createSpan({ cls: 'slatio-count', text: String(m.kept.length) });
    for (const entry of m.kept) {
      const row = root.createDiv({ cls: 'slatio-row' });
      const main = row.createDiv({ cls: 'slatio-row-main' });
      main.createDiv({ cls: 'slatio-path', text: entry.copyPath });
      main.createDiv({ cls: 'slatio-muted', text: 'Edited on two devices' });
      button(row, { action: 'openCopy', label: 'Open copy', primary: false, disabled: false, path: entry.copyPath }, onAction);
    }
    button(root, { action: 'dismissKept', label: 'Dismiss all', primary: false, disabled: false }, onAction);
  }

  const heading = root.createDiv({ cls: 'slatio-section' });
  heading.createSpan({ text: 'Messages' });
  if (m.messages.every(message => message.type !== 'local')) heading.createSpan({ cls: 'slatio-muted', text: 'from Slatio' });
  for (const message of m.messages) {
    const row = root.createDiv({ cls: 'slatio-row' });
    const main = row.createDiv({ cls: 'slatio-row-main' });
    main.createDiv({ text: message.title });
    main.createDiv({ cls: 'slatio-muted', text: message.sub });
    if (message.dismissible !== false) button(row, { action: 'dismissMessage', label: 'Dismiss', primary: false, disabled: false, id: message.id }, onAction);
  }
  if (m.messages.length === 0) root.createDiv({ cls: 'slatio-muted', text: 'No messages from Slatio.' });

  for (const note of m.notes) root.createDiv({ cls: 'slatio-muted slatio-note', text: note });

  if (m.details.length > 0) {
    const list = root.createEl('dl', { cls: 'slatio-details slatio-kv' });
    for (const [label, value] of m.details) {
      list.createEl('dt', { text: label });
      list.createEl('dd', { text: value });
    }
  }

  const footer = root.createDiv({ cls: 'slatio-footer' });
  for (const b of m.footer) button(footer, b, onAction, b.action === 'openSettings');
}
