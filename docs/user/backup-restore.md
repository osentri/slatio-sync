# Back up and restore

Slatio Sync does not replace a backup. Keep a copy of your vault outside Obsidian before you pair it. Then recover from a bad sync with the steps below.

## What the plugin keeps

| Item | Where it is | Kept in a file sync? |
|---|---|---|
| Your notes and attachments | The vault folder | Yes. This is your data. |
| Conflict copies | The vault folder, next to the note | Yes |
| Moved local versions from a restore | The `.trash` folder in the vault | Yes |
| Non-secret plugin values, the vault binding ID and device markers | `<vault>/.obsidian/plugins/slatio-sync/data.json` | Yes. A copied folder is not this device. |
| Vault keys, password and authority public key | Obsidian secret storage | No |
| Device identity and trust values | Device-local storage for the vault | No |
| Per-file sync state and merge bases | IndexedDB database `slatio-sync-device` | No |
| Logs | `<vault>/.obsidian/plugins/slatio-sync/logs/slatio-sync.log` | Yes, unless you exclude it |
| Network self-test result | `net-selftest.txt` in the plugin folder | Yes |

The plugin does not store note content in its logs. It shows counts only in notices and in the panel.

## Before the first sync

1. Quit Obsidian.
2. Copy the whole vault folder to a backup location outside Obsidian. Replace `<vault>` with your vault path and `<backup>` with your backup folder.

```sh
cp -R "<vault>" "<backup>/vault-before-slatio-sync"
```

3. Check that the copy holds your notes.
4. Start Obsidian and pair the vault. See [Set up sync](setup.md).

## Copies and restores of a paired vault

- Do not copy a paired vault folder to another device and pair it there as it is. The copy shows **This vault folder was copied from another device. Pair it again.** and loads no identity.
- To pair a copy with a different Slatio vault, press **Forget…** under **Advanced**, then **Vault binding**. If the plugin says the binding was kept, delete `data.json` in the copy's plugin folder and restart Obsidian, then pair.
- Restoring a whole-Mac backup also restores the device state. Pair the device again after the restore.
- Reinstalling Obsidian with its app data removed unpairs the device. Pair the device again.

## Recover from a bad sync

Use the first step that fits. Each step keeps your notes unless it says otherwise.

1. **Pause a large change.** If more than 20 notes and more than 25% of synced notes differ, sync stops and shows a large-change dialog. Press **Not now** to keep your notes as they are. Nothing uploads until you choose.
2. **Restore from Slatio.** In the large-change dialog, press **Restore from Slatio**. The plugin pulls the server version, moves the held local versions to `.trash`, and pulls again. A notice reports the count. The local versions stay in `.trash`.
3. **Read a kept copy.** Open the sync panel. Under **Kept both versions**, press **Open copy** to read the other version.
4. **Give up an unfinished restore.** If a restore cannot finish, open Settings, then **Slatio Sync**, then **Recovery**. Press **Give up restore** only when you accept the result. Local versions that were not moved to `.trash` may then upload or stay as conflict copies.
5. **Reset trust memory.** Use **Reset trust memory** only when Slatio refuses checkpoints that you know are valid. It clears only the stored trust floor.
6. **Restore an older note.** The plugin has no version history. Copy the note back from your own backup, made as described in [Before the first sync](#before-the-first-sync).

## Conflict copies

When two devices change the same lines of a note, the newer edit stays in the note. The other version is saved next to it as:

```text
Note (conflict, <device>, YYYY-MM-DD HH.MM).md
```

- Read the copy. Merge the text you need into the note. Then delete the copy.
- **Dismiss all** clears the list in the sync panel. It does not delete the copy files.
- If you delete a copy just before a pull, it can come back.

## Server backups

- The Slatio server holds the vault key and the device logins. Back up the server as its own service. The server backup steps are in the Slatio server user docs. Unverified: the page name. Add a link when that page exists.
- The Recovery Kit is created in Slatio. Keep it offline. It holds a random recovery key that opens the vault key. The plugin has no code for the Recovery Kit (no match in `plugin/src`).
- The CouchDB host stores only encrypted data. Its backups do not hold note content or file names, but they hold old ciphertext. See [SECURITY.md](../../SECURITY.md).

## Open items

- Unverified: whether **Dismiss all** and the copy files behave as described in a live session. The code clears the list only.
- Unverified: the Recovery Kit steps in Slatio.
- Unverified: whether Obsidian file recovery or other tools can roll back a note after a sync.

## Verified against

- plugin/src/settings-tab.ts (Recovery, Trust memory, Unfinished restore, Advanced, Stored keys, Vault binding)
- plugin/src/brake-dialog.ts (Not now, Apply changes, Restore from Slatio, Send changes)
- plugin/src/main.ts (restoreBrake, dismissKept, copyLastLogs)
- plugin/src/merge.ts (conflictCopyName)
- plugin/src/pull-collisions.ts (conflict copy reuse and numbering)
- plugin/src/pull.ts (BRAKE_MIN_FILES, BRAKE_MAX_SHARE)
- plugin/README.md (what stays local, known limits, vault binding, copied folder)
- docs/decisions/0005-conflict-copies-next-to-note.md
- docs/decisions/0007-offline-recovery-kit.md
- SECURITY.md (key epochs, Recovery Kit, backups)
- CHANGELOG.md (v0.0.71)
