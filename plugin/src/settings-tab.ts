import { App, Modal, PluginSettingTab, Platform, Setting, ButtonComponent, TextComponent, setIcon, type IconName } from 'obsidian';
import type SlatioSyncPlugin from './main.js';
import type { StatusLocation } from './settings.js';
import { createSecrets, type SecretName } from './secrets.js';
import { clearPairing, forgetVaultBinding, isPaired } from './pair-glue.js';
import { forgetKeptNotice, resetTrustMemory, takeReplaceKeys } from './device-session.js';
import { applyDeviceName } from './device-name.js';
import { startPairing, redactPairingError } from './pair-ui.js';
import { obsidianApi } from './obsidian-api.js';
import { statusView } from './status-chip.js';
import type { StatusSnapshot } from './status.js';

/** Arms the one-shot override for this vault: the next pairing may replace keys stored for it. Never silent: the pairing says so. */
export function confirmReplaceKeys(plugin: SlatioSyncPlugin): void {
  const modal = new Modal(plugin.app);
  modal.titleEl.setText('Replace stored keys?');
  modal.contentEl.createEl('p', { text: 'This replaces keys stored for this vault in this app. Only do this if no other folder on this device uses this vault.' });
  new ButtonComponent(modal.contentEl).setButtonText('Replace stored keys').setWarning().onClick(() => {
    plugin.replaceKeys = { armed: true, vaultId: plugin.folderVaultId };
    plugin.log.info('settings.change', { keys: ['replaceKeys'] });
    modal.close();
    plugin.notify('The next pairing replaces the stored keys for this vault.');
  });
  modal.open();
}

/** Shared by the Advanced button and the command. The next pairing decides the Slatio vault. */
export function confirmForgetVaultBinding(plugin: SlatioSyncPlugin, done: () => void = () => undefined): void {
  const modal = new Modal(plugin.app);
  modal.titleEl.setText('Forget vault binding?');
  modal.contentEl.createEl('p', { text: 'This Obsidian vault will be treated as new. The next pairing decides its Slatio vault.' });
  new ButtonComponent(modal.contentEl).setButtonText('Forget vault binding').setWarning().onClick(() => {
    plugin.settings = forgetVaultBinding(plugin.settings, plugin.deviceLocal);
    plugin.log.info('settings.change', { keys: ['vaultBinding'] });
    modal.close();
    void plugin.saveSettings().then(async () => {
      const kept = forgetKeptNotice(await plugin.loadData() as Record<string, unknown> | null);
      if (kept) plugin.notify(kept);
      done();
    });
  });
  new ButtonComponent(modal.contentEl).setButtonText('Cancel').onClick(() => modal.close());
  modal.open();
}

const fields = [
  ['couchUrl', 'CouchDB URL'], ['dbName', 'Database name'], ['username', 'Username'],
  ['vaultId', 'Vault ID'], ['deviceName', 'Device name'],
] as const;

export class SyncSettingsTab extends PluginSettingTab {
  private unsubscribe: (() => void) | undefined;
  private refreshName: (() => void) | undefined;
  private topEl: HTMLElement | undefined;
  constructor(app: App, private plugin: SlatioSyncPlugin) { super(app, plugin); }
  private redrawTop(): void { if (this.topEl) this.drawTop(this.topEl, this.plugin.status.get()); }
  /** Closing the settings tab stops the badge updates and disarms the keys override: neither outlives the screen. */
  hide(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    takeReplaceKeys(this.plugin.replaceKeys);
  }

  display(): void {
    const { containerEl } = this;
    this.unsubscribe?.();
    this.refreshName = undefined;
    containerEl.empty();
    const paired = isPaired(this.plugin.settings, this.plugin.secrets);
    const top = containerEl.createEl('div', { cls: 'slatio-settings-top' });
    this.topEl = top;
    this.unsubscribe = this.plugin.status.subscribe(snapshot => { this.drawTop(top, snapshot); this.refreshName?.(); });
    this.drawTop(top, this.plugin.status.get());

    if (paired) {
      let draft = this.plugin.settings.deviceName;
      let typed = false;
      let field: TextComponent | undefined;
      // A name adopted from Slatio replaces the field unless the user is typing; Apply then sends what the field shows.
      this.refreshName = () => {
        const shown = this.plugin.settings.pendingRename?.name ?? this.plugin.settings.deviceName;
        if (!typed && field && field.getValue() !== shown) field.setValue(shown);
      };
      const nameDesc = 'Shared with Slatio. Apply sends it, and a rename made in Slatio shows here.';
      const nameSetting = new Setting(containerEl).setName('Device name').setDesc(nameDesc)
        .addText(input => { field = input; input.setValue(draft).onChange(value => { draft = value; typed = true; }); })
        .addButton(button => button.setButtonText('Apply').onClick(async () => {
          const applied = applyDeviceName(this.plugin.settings, draft, Date.now());
          if (!applied.ok) { nameSetting.setDesc(applied.notice); return; }
          nameSetting.setDesc(nameDesc);
          typed = false;
          this.plugin.settings = applied.state;
          this.plugin.log.info('settings.change', { keys: ['device name'] });
          await this.plugin.saveSettings();
          await this.plugin.syncDeviceName();
          this.redrawTop();
          this.plugin.notify(this.plugin.settings.pendingRename ? 'Device name saved. Slatio gets it at the next sync.' : 'Device name sent to Slatio.');
        }));
      new Setting(containerEl).setName('Pairing').setDesc('Removing keeps your notes here and stops sync.').addButton(button => button.setButtonText('Remove pairing…').setWarning().onClick(() => {
        const modal = new Modal(this.app);
        modal.titleEl.setText('Remove pairing?');
        modal.contentEl.createEl('p', { text: 'This removes the pairing keys from this device and stops sync.' });
        new ButtonComponent(modal.contentEl).setButtonText('Remove pairing').setWarning().onClick(() => {
          clearPairing({ secrets: this.plugin.secrets, settings: this.plugin.settings, save: settings => { this.plugin.settings = settings; } });
          this.plugin.pairingHost = '';
          modal.close(); void this.plugin.pairingChanged(false).then(() => this.display());
        });
        new ButtonComponent(modal.contentEl).setButtonText('Cancel').onClick(() => modal.close());
        modal.open();
      }));
    } else {
      let link = '';
      new Setting(containerEl).setName('Pairing link').setDesc('Paste a link from Slatio, Access.').addText(input => input.setPlaceholder('obsidian://slatio-sync?...').onChange(value => { link = value; })).addButton(button => {
        button.setButtonText('Pair').setCta().onClick(() => { void startPairing(this.plugin, link, obsidianApi).then(() => this.display()).catch(error => { this.plugin.lastPairingError = redactPairingError(`Pairing failed: ${error instanceof Error ? error.message : String(error)}`, link); this.plugin.log.error('pair.error', { error: this.plugin.lastPairingError }); this.plugin.notify(this.plugin.lastPairingError); }); });
        button.buttonEl.addClass('slatio-pair-btn');
      });
      containerEl.createEl('p', { cls: 'slatio-muted', text: 'In Slatio open Access, then Pair a device, and copy the link. Opening the link on this device starts here by itself.' });
    }

    if (!Platform.isMobile) {
      new Setting(containerEl).setName('Status location').setDesc('Where the sync status shows.').addDropdown(dropdown => dropdown.addOptions({ both: 'Status bar and ribbon', statusbar: 'Status bar', ribbon: 'Ribbon' }).setValue(this.plugin.settings.statusLocation ?? 'both').onChange(async value => {
        this.plugin.settings.statusLocation = value as StatusLocation;
        this.plugin.applyStatusLocation();
        this.plugin.log.info('settings.change', { keys: ['statusLocation'] });
        await this.plugin.saveSettings();
      }));
    }

    new Setting(containerEl).setName('Diagnostics').setHeading();
    new Setting(containerEl).setName('Log level').addDropdown(dropdown => dropdown.addOptions({ info: 'Info', debug: 'Debug', warn: 'Warn', error: 'Error' }).setValue(this.plugin.settings.logLevel ?? 'info').onChange(async value => { this.plugin.settings.logLevel = value as NonNullable<typeof this.plugin.settings.logLevel>; this.plugin.log.info('settings.change', { keys: ['logLevel'] }); await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName('Logs').setDesc('Files rotate at 2 MB, 5 kept.')
      .addButton(button => button.setButtonText('Copy last 200 lines').onClick(() => { void this.plugin.copyLastLogs(); }))
      .addButton(button => button.setButtonText('Copy folder path').onClick(() => { void navigator.clipboard.writeText(`${this.plugin.pluginDir()}/logs`); this.plugin.notify('Copied log folder path.'); }));

    // Recovery: a stored floor above what the server serves refuses checkpoints. This forgets it, once, with confirmation.
    if (paired) {
      new Setting(containerEl).setName('Recovery').setHeading();
      new Setting(containerEl).setName('Trust memory').setDesc('Forgets the newest checkpoint this device has seen. Use only when Slatio refuses checkpoints you know are valid.').addButton(button => button.setButtonText('Reset…').setWarning().onClick(() => {
        const modal = new Modal(this.app);
        modal.titleEl.setText('Reset trust memory?');
        modal.contentEl.createEl('p', { text: 'The next checkpoint from Slatio is accepted from the server without a check against the history this device has seen. Reset only if you trust the server now.' });
        new ButtonComponent(modal.contentEl).setButtonText('Reset trust memory').setWarning().onClick(() => {
          modal.close();
          this.plugin.log.info('settings.change', { keys: ['trustMemory'] });
          void (async () => {
            // Separate steps: once the floor is deleted, the reset is reported as done even if the restart fails.
            try { await resetTrustMemory(this.plugin.stateFiles()); }
            catch (error) { this.plugin.notify(`Trust memory was not reset: ${error instanceof Error ? error.name : 'unknown error'}`); return; }
            this.plugin.notify('Trust memory was reset. The next checkpoint is accepted from the server.');
            try { await this.plugin.pairingChanged(true); }
            catch { this.plugin.notify('Trust memory was reset, but sync did not restart. Restart Obsidian.'); }
          })();
        });
        modal.open();
      }));
    }

    // Shown only while a restore cannot finish. Giving up is the owner's choice: nothing gives up on its own.
    if (paired && this.plugin.status.get().restoreReason !== null) {
      new Setting(containerEl).setName('Unfinished restore').setDesc('Giving up lets sync continue. Local versions that were not moved to .trash may then be uploaded or kept as conflict copies.').addButton(button => button.setButtonText('Give up restore…').setWarning().onClick(() => {
        const modal = new Modal(this.app);
        modal.titleEl.setText('Give up restore?');
        modal.contentEl.createEl('p', { text: 'Giving up lets sync continue. Local versions that were not moved to .trash may then be uploaded or kept as conflict copies.' });
        new ButtonComponent(modal.contentEl).setButtonText('Give up restore').setWarning().onClick(() => {
          modal.close();
          this.plugin.log.info('settings.change', { keys: ['restore'] });
          void (async () => {
            try { await this.plugin.giveUpPendingRestore(); }
            catch (error) { this.plugin.notify(`The restore was not given up: ${error instanceof Error ? error.name : 'unknown error'}`); return; }
            try { await this.plugin.pairingChanged(true); }
            catch { this.plugin.notify('The restore was given up, but sync did not restart. Restart Obsidian.'); }
            this.display();
          })();
        });
        new ButtonComponent(modal.contentEl).setButtonText('Cancel').onClick(() => modal.close());
        modal.open();
      }));
    }

    if (!paired) {
      const details = containerEl.createEl('details');
      details.createEl('summary', { text: 'Advanced' });
      new Setting(details).setName('Vault binding').setDesc('Which Slatio vault this Obsidian vault belongs to.').addButton(button => button.setButtonText('Forget…').setWarning().onClick(() => confirmForgetVaultBinding(this.plugin, () => this.display())));
      if (!this.plugin.session.paired && this.plugin.folderVaultId && createSecrets(this.plugin.app.secretStorage, () => this.plugin.folderVaultId).has('password')) {
        new Setting(details).setName('Stored keys').setDesc('Keys already stored for this vault in this app.').addButton(button => button.setButtonText('Replace…').setWarning().onClick(() => confirmReplaceKeys(this.plugin)));
      }
      details.createEl('p', { text: 'Developer settings. Manual connection fields are for a test vault only.' });
      for (const [key, label] of fields) new Setting(details).setName(label).addText((input) => input
      .setValue(this.plugin.settings[key])
      .setDisabled(!this.plugin.session.paired) // identity is typed only through pairing
      .onChange(async (value) => { this.plugin.settings[key] = value; this.plugin.log.info('settings.change', { keys: [key] }); await this.plugin.saveSettings(); }));
      this.addSecret(details, 'password', 'Password');
      this.addSecret(details, 'vaultKeys', 'Vault keys JSON');
      this.addSecret(details, 'authorityPublic', 'Authority public key');
    }
  }

  /** The heading with the status badge, and the pairing line. Redrawn on each status change; the rest of the tab is not. */
  private drawTop(top: HTMLElement, snapshot: StatusSnapshot): void {
    top.empty();
    const head = new Setting(top).setName('Slatio').setHeading().nameEl;
    head.addClass('slatio-settings-head');
    const view = statusView(snapshot.state);
    const badge = head.createEl('span', { cls: 'slatio-badge' });
    badge.setAttr('aria-label', view.label);
    badge.setAttr('data-state', view.state);
    badge.setAttr('data-role', view.role);
    badge.setAttr('data-spin', String(view.spin));
    setIcon(badge.createEl('span', { cls: 'slatio-glyph' }), view.glyph as IconName);
    const paired = isPaired(this.plugin.settings, this.plugin.secrets);
    badge.createEl('span', { cls: 'slatio-word', text: snapshot.state === 'off' ? 'Not paired' : view.word });
    top.createEl('p', { cls: 'slatio-muted', text: paired ? `Paired with ${this.plugin.pairingHost} as ${this.plugin.settings.deviceName}.` : 'Not paired.' });
  }

  private addSecret(containerEl: HTMLElement, name: SecretName, label: string): void {
    new Setting(containerEl).setName(label).addText((input) => {
      input.inputEl.type = 'password';
      input.setDisabled(!this.plugin.session.paired); // secrets are typed only through pairing
      input.setPlaceholder(this.plugin.secrets.has(name) ? 'set' : 'not set');
      input.onChange((value) => {
        if (!value) return;
        const result = this.plugin.secrets.set(name, value); this.plugin.log.info('settings.change', { keys: [name] });
        input.setValue('');
        input.setPlaceholder(result.ok ? 'set' : 'not set');
      });
    });
  }
}
