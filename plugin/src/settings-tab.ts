import { App, Modal, PluginSettingTab, Platform, Setting, ButtonComponent, TextComponent, setIcon } from 'obsidian';
import type { SettingDefinitionItem, SettingDefinitionRender } from 'obsidian';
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
  new ButtonComponent(modal.contentEl).setButtonText('Replace stored keys').setDestructive().onClick(() => {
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
  new ButtonComponent(modal.contentEl).setButtonText('Forget vault binding').setDestructive().onClick(() => {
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
    super.hide();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    takeReplaceKeys(this.plugin.replaceKeys);
  }

  /** Pure: returns the definitions only. The status subscription starts when the header row renders. */
  getSettingDefinitions(): SettingDefinitionItem[] {
    const paired = isPaired(this.plugin.settings, this.plugin.secrets);
    const nameDesc = 'Shared with Slatio. Apply sends it, and a rename made in Slatio shows here.';
    const header: SettingDefinitionItem = {
      name: 'Slatio',
      searchable: false,
      render: (setting): () => void => {
        const top = setting.settingEl;
        top.empty();
        top.addClass('slatio-settings-top');
        this.topEl = top;
        this.unsubscribe?.();
        this.unsubscribe = this.plugin.status.subscribe(snapshot => { this.drawTop(top, snapshot); this.refreshName?.(); });
        this.drawTop(top, this.plugin.status.get());
        return () => {
          if (this.topEl !== top) return; // a newer header row already replaced this one (its render ended our subscription)
          this.unsubscribe?.();
          this.unsubscribe = undefined;
          this.refreshName = undefined;
          this.topEl = undefined;
        };
      },
    };

    const pairingItems: SettingDefinitionItem[] = paired ? [
      {
        name: 'Device name',
        desc: nameDesc,
        render: (setting) => {
          let draft = this.plugin.settings.deviceName;
          let typed = false;
          let field: TextComponent | undefined;
          // A name adopted from Slatio replaces the field unless the user is typing; Apply then sends what the field shows.
          this.refreshName = () => {
            const shown = this.plugin.settings.pendingRename?.name ?? this.plugin.settings.deviceName;
            if (!typed && field && field.getValue() !== shown) field.setValue(shown);
          };
          setting.addText(input => { field = input; input.setValue(draft).onChange(value => { draft = value; typed = true; }); })
            .addButton(button => button.setButtonText('Apply').onClick(async () => {
              const applied = applyDeviceName(this.plugin.settings, draft, Date.now());
              if (!applied.ok) { setting.setDesc(applied.notice); return; }
              setting.setDesc(nameDesc);
              typed = false;
              this.plugin.settings = applied.state;
              this.plugin.log.info('settings.change', { keys: ['device name'] });
              await this.plugin.saveSettings();
              await this.plugin.syncDeviceName();
              this.redrawTop();
              this.plugin.notify(this.plugin.settings.pendingRename ? 'Device name saved. Slatio gets it at the next sync.' : 'Device name sent to Slatio.');
            }));
        },
      },
      {
        name: 'Pairing',
        desc: 'Removing keeps your notes here and stops sync.',
        render: (setting) => {
          setting.addButton(button => button.setButtonText('Remove pairing…').setDestructive().onClick(() => {
            const modal = new Modal(this.app);
            modal.titleEl.setText('Remove pairing?');
            modal.contentEl.createEl('p', { text: 'This removes the pairing keys from this device and stops sync.' });
            new ButtonComponent(modal.contentEl).setButtonText('Remove pairing').setDestructive().onClick(() => {
              clearPairing({ secrets: this.plugin.secrets, settings: this.plugin.settings, save: settings => { this.plugin.settings = settings; } });
              this.plugin.pairingHost = '';
              modal.close(); void this.plugin.pairingChanged(false).then(() => this.update());
            });
            new ButtonComponent(modal.contentEl).setButtonText('Cancel').onClick(() => modal.close());
            modal.open();
          }));
        },
      },
    ] : [
      {
        name: 'Pairing link',
        desc: 'Paste a link from Slatio: open Access, then Pair a device, and copy the link. Opening the link on this device starts here by itself.',
        render: (setting) => {
          let link = '';
          setting.addText(input => input.setPlaceholder('obsidian://slatio-sync?...').onChange(value => { link = value; })).addButton(button => {
            button.setButtonText('Pair').setCta().onClick(() => { void startPairing(this.plugin, link, obsidianApi).then(() => this.update()).catch(error => { this.plugin.lastPairingError = redactPairingError(`Pairing failed: ${error instanceof Error ? error.message : String(error)}`, link); this.plugin.log.error('pair.error', { error: this.plugin.lastPairingError }); this.plugin.notify(this.plugin.lastPairingError); }); });
            button.buttonEl.addClass('slatio-pair-btn');
          });
        },
      },
    ];

    const diagnostics: SettingDefinitionItem = {
      type: 'group',
      heading: 'Diagnostics',
      items: [
        {
          name: 'Log level',
          render: (setting) => {
            setting.addDropdown(dropdown => dropdown.addOptions({ info: 'Info', debug: 'Debug', warn: 'Warn', error: 'Error' }).setValue(this.plugin.settings.logLevel ?? 'info').onChange(async value => { this.plugin.settings.logLevel = value as NonNullable<typeof this.plugin.settings.logLevel>; this.plugin.log.info('settings.change', { keys: ['logLevel'] }); await this.plugin.saveSettings(); }));
          },
        },
        {
          name: 'Logs',
          desc: 'Files rotate at 2 MB, 5 kept.',
          render: (setting) => {
            setting.addButton(button => button.setButtonText('Copy last 200 lines').onClick(() => { void this.plugin.copyLastLogs(); }))
              .addButton(button => button.setButtonText('Copy folder path').onClick(() => { void navigator.clipboard.writeText(`${this.plugin.pluginDir()}/logs`); this.plugin.notify('Copied log folder path.'); }));
          },
        },
      ],
    };

    // Recovery: a stored floor above what the server serves refuses checkpoints. This forgets it, once, with confirmation.
    const recovery: SettingDefinitionItem = {
      type: 'group',
      heading: 'Recovery',
      items: [
        {
          name: 'Trust memory',
          desc: 'Forgets the newest checkpoint this device has seen. Use only when Slatio refuses checkpoints you know are valid.',
          render: (setting) => {
            setting.addButton(button => button.setButtonText('Reset trust memory…').setDestructive().onClick(() => {
              const modal = new Modal(this.app);
              modal.titleEl.setText('Reset trust memory?');
              modal.contentEl.createEl('p', { text: 'The next checkpoint from Slatio is accepted from the server without a check against the history this device has seen. Reset only if you trust the server now.' });
              new ButtonComponent(modal.contentEl).setButtonText('Reset trust memory').setDestructive().onClick(() => {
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
          },
        },
        // Shown only while a restore cannot finish. Giving up is the owner's choice: nothing gives up on its own.
        {
          name: 'Unfinished restore',
          desc: 'Giving up lets sync continue. Local versions that were not moved to .trash may then be uploaded or kept as conflict copies.',
          visible: () => this.plugin.status.get().restoreReason !== null,
          render: (setting) => {
            setting.addButton(button => button.setButtonText('Give up restore…').setDestructive().onClick(() => {
              const modal = new Modal(this.app);
              modal.titleEl.setText('Give up restore?');
              modal.contentEl.createEl('p', { text: 'Giving up lets sync continue. Local versions that were not moved to .trash may then be uploaded or kept as conflict copies.' });
              new ButtonComponent(modal.contentEl).setButtonText('Give up restore').setDestructive().onClick(() => {
                modal.close();
                this.plugin.log.info('settings.change', { keys: ['restore'] });
                void (async () => {
                  try { await this.plugin.giveUpPendingRestore(); }
                  catch (error) { this.plugin.notify(`The restore was not given up: ${error instanceof Error ? error.name : 'unknown error'}`); return; }
                  try { await this.plugin.pairingChanged(true); }
                  catch { this.plugin.notify('The restore was given up, but sync did not restart. Restart Obsidian.'); }
                  this.update();
                })();
              });
              new ButtonComponent(modal.contentEl).setButtonText('Cancel').onClick(() => modal.close());
              modal.open();
            }));
          },
        },
      ],
    };

    const advanced: SettingDefinitionItem | undefined = paired ? undefined : {
      type: 'page',
      name: 'Advanced',
      desc: 'Developer settings. Manual connection fields are for a test vault only.',
      items: [
        {
          name: 'Vault binding',
          desc: 'Which Slatio vault this Obsidian vault belongs to.',
          render: (setting) => {
            setting.addButton(button => button.setButtonText('Forget vault binding…').setDestructive().onClick(() => confirmForgetVaultBinding(this.plugin, () => this.update())));
          },
        },
        ...(!this.plugin.session.paired && this.plugin.folderVaultId && createSecrets(this.plugin.app.secretStorage, () => this.plugin.folderVaultId).has('password') ? [{
          name: 'Stored keys',
          desc: 'Keys already stored for this vault in this app.',
          render: (setting: Setting) => {
            setting.addButton(button => button.setButtonText('Replace stored keys…').setDestructive().onClick(() => confirmReplaceKeys(this.plugin)));
          },
        }] : []),
        ...fields.map(([key, label]): SettingDefinitionItem => ({
          name: label,
          render: (setting) => {
            setting.addText((input) => input
              .setValue(this.plugin.settings[key])
              .setDisabled(!this.plugin.session.paired) // identity is typed only through pairing
              .onChange(async (value) => { this.plugin.settings[key] = value; this.plugin.log.info('settings.change', { keys: [key] }); await this.plugin.saveSettings(); }));
          },
        })),
        this.secretField('password', 'Password'),
        this.secretField('vaultKeys', 'Vault keys JSON'),
        this.secretField('authorityPublic', 'Authority public key'),
      ],
    };

    return [
      header,
      ...pairingItems,
      {
        name: 'Status location',
        desc: 'Where the sync status shows.',
        visible: () => !Platform.isMobile,
        render: (setting) => {
          setting.addDropdown(dropdown => dropdown.addOptions({ both: 'Status bar and ribbon', statusbar: 'Status bar', ribbon: 'Ribbon' }).setValue(this.plugin.settings.statusLocation ?? 'both').onChange(async value => {
            this.plugin.settings.statusLocation = value as StatusLocation;
            this.plugin.applyStatusLocation();
            this.plugin.log.info('settings.change', { keys: ['statusLocation'] });
            await this.plugin.saveSettings();
          }));
        },
      },
      diagnostics,
      ...(paired ? [recovery] : []),
      ...(advanced ? [advanced] : []),
    ];
  }

  /** The heading with the status badge, and the pairing line. Redrawn on each status change; the rest of the tab is not. */
  private drawTop(top: HTMLElement, snapshot: StatusSnapshot): void {
    top.empty();
    const head = new Setting(top).setName('Slatio').setHeading().nameEl;
    head.addClass('slatio-settings-head');
    const view = statusView(snapshot.state);
    const badge = head.createSpan({ cls: 'slatio-badge' });
    badge.setAttr('aria-label', view.label);
    badge.setAttr('data-state', view.state);
    badge.setAttr('data-role', view.role);
    badge.setAttr('data-spin', String(view.spin));
    setIcon(badge.createSpan({ cls: 'slatio-glyph' }), view.glyph);
    const paired = isPaired(this.plugin.settings, this.plugin.secrets);
    badge.createSpan({ cls: 'slatio-word', text: snapshot.state === 'off' ? 'Not paired' : view.word });
    top.createEl('p', { cls: 'slatio-muted', text: paired ? `Paired with ${this.plugin.pairingHost} as ${this.plugin.settings.deviceName}.` : 'Not paired.' });
  }

  private secretField(name: SecretName, label: string): SettingDefinitionRender {
    return {
      name: label,
      render: (setting) => {
        setting.addText((input) => {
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
      },
    };
  }
}
