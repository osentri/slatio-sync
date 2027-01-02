# Limits

Read this page before you pair a vault. It lists what Slatio Sync supports, what it does not sync, and known issues.

## Platforms and versions

| Item | Limit |
|---|---|
| Obsidian version | 1.13.0 or later (`minAppVersion`) |
| Desktop | Supported. The status bar item and the **Status location** setting are desktop only. |
| iPhone | Supported. The plugin is not desktop only. The status channel writes only while Obsidian runs. |
| iPad | Unverified. |
| Android | Android is expected to work but has not been tested yet. |

Decision 0017 scopes version 1 to macOS and iPhone. Windows and Linux are not covered by that decision. Unverified: their behaviour.

On mobile, the plugin pauses while Obsidian is in the background. It resumes when you return.

## Size limits

| Item | Limit | Effect |
|---|---|---|
| File size on mobile | 50 MB | Skipped in both directions. A notice counts it. |
| File size on desktop | 200 MB | Skipped in both directions. A notice counts it. |
| Note size for merge base | 5 MB | Above this, there is no merge base. Conflicts are saved as copies. |
| Path length | 1024 bytes | Longer paths are not synced. |
| Extension field | 1 MiB per record | The extra field is dropped from that write. The note still syncs. |

A skipped remote file is tried again only when its record changes.

## File types and what syncs

- All files in the vault sync, except the `.obsidian` configuration folder. The plugin refuses paths in that folder.
- Markdown notes: merged line by line, with the last synced text as the base.
- JSON and `.canvas` files: merged key by key.
- Other binary files: never merged. A conflict keeps both versions.
- A byte order mark (BOM) at the start of a file is kept through a merge.
- Deletes write a tombstone. A new file at the same path works.

## Not synced

- The `.obsidian` configuration folder.
- Device state: the device login, identity and trust values, and per-file sync state. These stay outside the vault folder and are not in a file sync.

## Conflict rules

| Case | Result |
|---|---|
| Markdown, edits in different places | Merged automatically. |
| Markdown, same lines changed on two devices | The newer edit stays in the note. The other version is saved as `Note (conflict, <device>, YYYY-MM-DD HH.MM).md`. |
| Note edited on one device and deleted on another | The note comes back. |
| Two new files at the same path, or a paired folder that already has the note | Both are kept. The server's version keeps the name; the local version becomes the conflict copy, whatever the file dates say. |
| An edit to a note whose server version is over this device's size limit | Your version is renamed to a conflict copy and sent. The large version stays on the server. |
| Note deleted on another device | The file moves to the vault's `.trash` folder, whatever Obsidian's **Deleted files** setting says. |
| Two notes whose names differ only in letter case | The second note is renamed to `<name> (case conflict <device>)`. Links are not rewritten. |
| Which copy keeps the path when both sides changed a synced note | The file with the later modified time. Device clocks are not synchronised. |

## Safety limits

- **Large change pause.** If more than 20 notes and more than 25% of synced notes differ, nothing uploads. A dialog asks you to press **Send changes**, **Restore from Slatio** or **Not now**.
- **Retry.** A failed upload is retried after 5 seconds. The delay doubles up to 5 minutes. An item that still fails is shown as stuck in the sync panel.

## Known issues

These are accepted risks in the current build. Check them before you rely on the plugin for important notes.

- A binary file, or a text file with a BOM, that you edit in the same few milliseconds as the plugin writes it can be overwritten.
- A character typed in the same instant that another device's change is written into an open note can be lost. The change itself is kept.
- A move made outside Obsidian is seen as a delete and a create. The file gets a new ID.
- The startup scan misses a same-size edit that keeps the file's modified time. This can happen on FAT, exFAT or HFS+, and after tools that restore modified times, such as `cp -p`.
- If the device loses power during a write, the note can be incomplete. The full version from the other device is kept as a conflict copy.
- If Obsidian quits during a pull, the other device's version can take the note name. Your newer text is kept in a conflict copy.
- A deleted conflict copy can come back if you delete it just before a pull.
- Two Obsidian windows on one vault share the same stores.
- Removing a device stops its database access. Key rotation is not available yet, so keys the device already holds are not taken back.
- Restoring a whole-Mac backup also restores device state. Pair the device again.
- Storage eviction on iOS is not verified.
- Obsidian needs local storage API version 1.8.7 or later for the plugin's storage. The plugin minimum is 1.13.0.

## Open items

- Unverified: iPad and Windows or Linux behaviour.
- Unverified: iOS storage eviction.
- Unverified: the size-limit notice text in a live session.

## Verified against

- manifest.json (`minAppVersion`, `isDesktopOnly`)
- versions.json
- plugin/README.md (sizes, merging and conflicts, known limits, pull and push)
- plugin/src/main.ts (status bar on desktop only, mobile pause, 50 MB and 200 MB limits)
- plugin/src/settings-tab.ts (Status location desktop only)
- plugin/src/base-store.ts (5 MB merge base limit)
- plugin/src/vault-io.ts (`.obsidian` refused)
- plugin/src/pull.ts (BRAKE_MIN_FILES, BRAKE_MAX_SHARE)
- plugin/src/brake-dialog.ts (Send changes, Restore from Slatio, Not now)
- packages/sync-format/src/records.ts (MAX_PATH_BYTES)
- docs/ARCHITECTURE.md (conflict table)
- docs/STATUS-CHANNEL.md (iPhone writes while Obsidian runs)
- docs/decisions/0017-mac-and-iphone-only.md
- CHANGELOG.md (v0.0.65, v0.0.66 known limits, v0.0.71)
