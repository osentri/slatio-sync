# Set up sync

Pair one Obsidian vault with one Slatio vault. Then allow each device in Slatio. Pairing sends the vault keys to the device. Do this only for a vault you trust.

## Before you start

1. Install Slatio Sync. See [Install Slatio Sync](install.md).
2. Read [Back up and restore](backup-restore.md). Make a copy of the vault folder first.
3. Sign in to your Slatio server. Open the device pairing page.

## Pair the vault

1. In Slatio, choose **Pair a device**. Slatio shows a link and a QR code. The link works for 10 minutes and only once.
2. In Obsidian, open the link on the device. Or scan the QR code.
   - If the link does not open, open Settings, then **Slatio Sync**. Paste the link into **Pairing link**. Press **Pair**.
   - You can also run the command **Pair with Slatio**.
3. If the vault already holds more than three notes, Obsidian asks you to confirm. Read the note count. If the Slatio vault already holds notes, both sets merge into one vault. Press **Pair and merge** only if that is what you want.
4. Obsidian shows a 6-digit code and the text **Allow this device in Slatio**.
5. In Slatio, open the waiting device. Type the 6-digit code from Obsidian.
6. Press **Allow** in Slatio.
7. Wait until the status chip shows **Synced**.

If files you added outside Obsidian (for example in Finder) are listed under **Not synced** in the panel, reload Obsidian. Run **Slatio Sync: Rescan vault now** to check again.

To refuse a device, press **Deny** in Slatio. The pairing session ends. Obsidian does not receive any keys.

## Check the first sync

1. Open the sync panel. Use the **Slatio Sync** ribbon icon, on a phone or tablet the button in the note header, or run **Slatio Sync: Open sync panel**.
2. Read the status chip. It shows one of these states:

| State | Meaning |
|---|---|
| Synced | No changes are waiting. |
| Offline | The server cannot be reached. Your edits are kept and sent later. |
| Syncing | The plugin is sending or receiving changes. |
| Waiting | Sync waits for a condition to clear. |
| Needs you | Open the panel and read the message. |
| Stopped | Sync stopped. The panel gives the reason. |
| Off | Sync is not running for this vault. |

3. Run **Slatio Sync: Sync now** to start a sync at once.
4. If the state stays at **Stopped** or **Needs you**, run **Show last sync error**. Run **Show last pairing error** for a pairing problem.

## Check the connection

1. Run **Slatio Sync: Probe CouchDB connection** to test the database connection.
2. Run **Network self-test**. The plugin writes `net-selftest.txt` in the plugin folder.
3. Run **Slatio Sync: Show connection settings status** to see whether the connection settings are set.

The database address must use `https`. Only `localhost`, `127.0.0.1` and `[::1]` may use `http`.

## Change a setting

Open Settings, then **Slatio Sync**.

- **Device name**: the name Slatio shows for this device. Press **Apply** to send it. If Slatio cannot be reached, the plugin keeps the new name and sends it at the next sync. A rename made in Slatio shows here.
- **Status location** (desktop only): choose **Status bar and ribbon**, **Status bar** or **Ribbon**.
- **Log level**: choose **Debug**, **Info**, **Warn** or **Error**.
- **Logs**: press **Copy last 200 lines** or **Copy folder path**.

Under **Advanced** you find the developer fields. Use them for a test vault only.

## Remove a device

1. Open Settings, then **Slatio Sync**.
2. Under **Pairing**, press **Remove pairing…**.
3. Press **Remove pairing** to confirm.

Removing the pairing keeps your notes in this vault. Sync stops on this device. Remove the device in Slatio too. Slatio then deletes the device login.

To pair this vault with a different Slatio vault, first press **Forget…** under **Advanced**, then **Vault binding**. You can also run **Forget vault binding**. The command refuses to run while the vault is paired. Remove the pairing first. If the plugin says the binding was kept, another paired device is still listed in the plugin data. To free a copy of the vault, delete `data.json` in its plugin folder and restart Obsidian.

## Status channel

For a Slatio vault, the plugin writes a short device status to the server database. The status holds the sync state and a reason. It never holds note paths, titles or content. Sync does not wait for this status. After a state change, the plugin writes after a 5-second delay. Otherwise it writes after a sync cycle, at most once every 5 minutes, or every 30 seconds while files wait (up to 200 writes a day). It writes no more than 300 times a day. Your other devices read this status to show that files are still uploading from another device.

## Next step

Go to [Back up and restore](backup-restore.md) and read the recovery steps. Then read [Limits](limits.md).

## Open items

- Unverified: the Slatio server labels **Pair a device**, **Allow** and **Deny**. They come from the server, not from this repository. Only the plugin labels are checked against `plugin/src`.
- Unverified: the 3-note confirmation threshold and the **Pair and merge** label in a live Obsidian session.
- Unverified: the status-chip meanings for Waiting and Off, and the Synced result of a first sync, in a live session.
- Unverified: the status-channel write limits in a live session.

## Verified against

- docs/PAIRING.md (sections 3, 4.1 to 4.5)
- docs/STATUS-CHANNEL.md (sections 1 and 6)
- plugin/README.md (pairing, vault binding, advanced settings, trust check, push and sync)
- plugin/src/settings-tab.ts (setting names, buttons, advanced section)
- plugin/src/main.ts (commands: Pair with Slatio, Show last pairing error, Show last sync error, Rescan vault now, Forget vault binding, Network self-test, Show connection settings status, Probe CouchDB connection, Sync now, Open sync panel)
- plugin/src/pair-ui.ts (confirmation and code dialog texts, Replace the stored keys)
- plugin/src/status.ts (state words: Synced, Syncing, Waiting, Needs you, Stopped, Off)
- plugin/src/status-chip.ts and plugin/src/sync-panel.ts (panel buttons)
- plugin/src/notices.ts (Pair again action)
- CHANGELOG.md (v0.0.70 removed-device notice)
