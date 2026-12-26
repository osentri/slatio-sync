import type { BrakeHold } from './status.js';
import type { PanelNode } from './sync-panel.js';

const BRAKE_SAMPLE = 5;
type Kind = 'Deleted' | 'Edited' | 'New' | 'Changed';
export interface BrakeView {
  /** scan: the held-changes dialog. pull: Apply changes for other devices' changes. */
  mode: 'scan' | 'pull';
  title: string;
  lead: string;
  counts: Array<{ label: Kind; value: number }>;
  /** Every held path, in order: the dialog lists all of them. */
  listed: Array<{ label: Kind; path: string }>;
  help: string;
  canSend: boolean;
  /** Shown after a Send changes press found held paths the dialog had not listed; empty otherwise. */
  notice: string;
}

/**
 * What the large-change dialog shows for a brake. Null when nothing should open: a brake that holds nothing.
 * Scan help copy follows src/startup-scan.ts: a mass edit queues nothing, and later edits still sync.
 */
export function brakeModel(brake: BrakeHold | null): BrakeView | null {
  if (!brake) return null;
  const deleted = brake.deleted ?? 0;
  const edited = brake.edited ?? 0;
  const added = brake.added ?? 0;
  const total = deleted + edited + added;
  if (total === 0) return null;
  const pull = brake.source === 'pull';
  const listed: BrakeView['listed'] = [
    ...brake.paths.deleted.map(path => ({ label: 'Deleted' as const, path })),
    ...brake.paths.edited.map(path => ({ label: (pull ? 'Changed' : 'Edited') as Kind, path })),
    ...brake.paths.added.map(path => ({ label: 'New' as const, path })),
  ];
  const notice = brake.changed === true ? 'The list changed. Check it again.' : '';
  if (pull) return {
    mode: 'pull',
    title: 'Many changes from your other devices',
    lead: `Your other devices changed or deleted ${total} ${total === 1 ? 'note' : 'notes'} at once. Slatio paused before applying them here.`,
    counts: [{ label: 'Changed', value: edited }, { label: 'Deleted', value: deleted }],
    listed,
    help: 'Apply changes updates this vault to match. Not now keeps your notes as they are; sync from your other devices stays paused.',
    canSend: false,
    notice,
  };
  const canSend = brake.canSend === true;
  return {
    mode: 'scan',
    title: 'Large change paused',
    lead: `Something on this device changed ${total} ${total === 1 ? 'note' : 'notes'} at once. Slatio paused so a mistake cannot spread to your other devices.`,
    counts: [{ label: 'Deleted', value: deleted }, { label: 'Edited', value: edited }, { label: 'New', value: added }],
    listed,
    help: canSend
      ? 'Send changes applies them to every device. Restore from Slatio puts back the server copy and moves your local versions to .trash. Not now keeps them on this device.'
      : 'Not now keeps them on this device.',
    canSend,
    notice,
  };
}

/** Draws the dialog into `root`: title, lead, counts, collapsed list, help, and the "Not now", "Restore from Slatio" and "Send changes" buttons. */
export function renderBrake(root: PanelNode, view: BrakeView, onClose: () => void, onSend: () => void, onRestore: () => void): void {
  root.empty();
  root.createEl('h2', { text: view.title });
  root.createEl('p', { text: view.lead });

  const counts = root.createEl('div', { cls: 'slatio-brake-counts' });
  for (const count of view.counts) {
    const cell = counts.createEl('div', { cls: 'slatio-brake-count' });
    cell.createEl('span', { cls: 'slatio-count', text: String(count.value) });
    cell.createEl('span', { cls: 'slatio-muted', text: count.label.toLowerCase() });
  }

  // The list stays short: five sample paths and "and N more", so it never pushes the buttons off screen.
  const list = root.createEl('div', { cls: 'slatio-brake-list' });
  const toggle = list.createEl('button', { cls: 'slatio-btn slatio-plain slatio-brake-toggle', text: 'Show list' });
  toggle.setAttr('type', 'button');
  const rows = list.createEl('div', { cls: 'slatio-brake-rows' });
  let open = false;
  toggle.addEventListener('click', () => {
    open = !open;
    toggle.setText(open ? 'Hide list' : 'Show list');
    rows.empty();
    if (!open) return;
    for (const item of view.listed.slice(0, BRAKE_SAMPLE)) {
      const row = rows.createEl('div', { cls: 'slatio-row' });
      row.createEl('div', { cls: 'slatio-muted', text: item.label });
      row.createEl('div', { cls: 'slatio-path', text: item.path });
    }
    if (view.listed.length > BRAKE_SAMPLE) rows.createEl('div', { cls: 'slatio-muted', text: `and ${view.listed.length - BRAKE_SAMPLE} more` });
  });

  if (view.notice) root.createEl('p', { text: view.notice });
  root.createEl('p', { cls: 'slatio-muted', text: view.help });

  const footer = root.createEl('div', { cls: 'slatio-footer slatio-brake-footer' });
  const notNow = footer.createEl('button', { cls: 'slatio-btn slatio-plain', text: 'Not now' });
  notNow.setAttr('type', 'button');
  notNow.addEventListener('click', onClose);
  if (view.mode === 'pull') {
    const apply = footer.createEl('button', { cls: 'slatio-btn', text: 'Apply changes' });
    apply.setAttr('type', 'button');
    apply.addEventListener('click', onSend);
  } else if (view.canSend) {
    const restore = footer.createEl('button', { cls: 'slatio-btn', text: 'Restore from Slatio' });
    restore.setAttr('type', 'button');
    restore.addEventListener('click', onRestore);
    const send = footer.createEl('button', { cls: 'slatio-btn', text: 'Send changes' });
    send.setAttr('type', 'button');
    send.addEventListener('click', onSend);
  }
}

/**
 * Keeps the dialog in step with the status: re-renders only when the dialog model changes and calls
 * onClose once the brake clears. Returns the unsubscribe; the caller runs it when the dialog closes.
 */
export function watchBrake(
  status: { get(): { brake: BrakeHold | null }; subscribe(listener: (snapshot: { brake: BrakeHold | null }) => void): () => void },
  root: PanelNode,
  onClose: () => void,
  /** Gets the brake exactly as this draw showed it, so a press sends that snapshot and no later one. */
  onSend: (brake: BrakeHold) => void,
  onRestore: (brake: BrakeHold) => void,
): () => void {
  let last = '';
  const draw = (snapshot: { brake: BrakeHold | null }): void => {
    const view = brakeModel(snapshot.brake);
    if (!view || !snapshot.brake) { onClose(); return; }
    const key = JSON.stringify(view);
    if (key === last) return;
    last = key;
    const shown = snapshot.brake;
    renderBrake(root, view, onClose, () => onSend(shown), () => onRestore(shown));
  };
  const stop = status.subscribe(draw);
  draw(status.get());
  return stop;
}
