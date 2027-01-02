# Slatio Sync plugin

Slatio Sync is an Obsidian plugin. It syncs a vault through CouchDB in Slatio Sync format v1. See [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).

This folder holds the plugin skeleton.

## Status

- Pre-release. The version is in `manifest.json` at the repository root (0.1.2 at the time of writing).
- It syncs a vault with a Slatio server: status chip, Slatio Sync panel, settings tab, pairing, push, pull, merge and conflict copies.
- It is not desktop only (`isDesktopOnly` is `false` in `manifest.json`), so it loads on mobile. Tested on macOS and iPhone; iPad, Windows and Linux are unverified; Android is expected to work but has not been tested yet.

## Build and test

You need Node.js and npm. Run these commands in this folder:

```sh
npm install      # install dependencies
npm run check    # type check (tsc --noEmit)
npm test         # unit tests (vitest)
npm run build    # bundle src/main.ts into ../main.js
```

## Acceptance tests

The acceptance tests run two simulated devices against an in-memory fake CouchDB (`test-support/fake-couch.ts`). The Slatio side is simulated too (`test-support/sim-slatio.ts`), and it signs checkpoints the way Slatio does. Run them with `npm test`.

- Ten scripted two-device scenarios (`test/two-device.test.ts`): merge, conflict copies, edit versus delete, renames, lost acknowledgement, withheld checkpoint, replayed old record, and key rotation.
- A seeded chaos test (`test/chaos.test.ts`) that injects faults with a fixed seed, so each run is repeatable.
- The chaos test runs in two phases. Phase 1 has no deletes or renames. It passes on all 25 seeds, and its ledger check passes too: every token written during the run is in the final vault of device A (note or conflict copy).
- Phase 2 adds deletes and renames. It runs 15 seeds, and no seed is listed as known failing. Token survival is checked in phase 2 too.

Two rules the acceptance runs settled:

- The pull reads the checkpoint before the changes feed, so a newer checkpoint that arrives during a pull cannot raise a false coverage alarm.
- A push checks only the signed header, not the full history, so a push cannot race with a full check.

Two files at one path: the file with the smallest file id keeps the name. The other file gets a conflict-copy name, on every device.

A chunk that already exists is accepted when it decrypts to the same content. A rename is no longer rejected by a byte-identical chunk check.

## Live test

`npm run test:live` runs `test-live/couch.live.test.ts` against CouchDB. It needs the test env file (`SLATIO_SYNC_TEST_ENV`, no default: set it to the path of your own env file). The test reads KEY=VALUE pairs in memory and never prints them. It is read-only (GET, `_all_docs` POST, `_changes`), and it refuses to run unless the database is `slatio-sync-dev`. `npm test` does not include it.

## Probe command

In Obsidian, run "Slatio Sync: Probe CouchDB connection" from the command palette. It measures a `requestUrl` long-poll inside Obsidian, which the Node live test cannot show. Run it by hand in the test vault only. The probe refuses an http address unless it is localhost, 127.0.0.1 or [::1].

## Install into a test vault

Use only a test vault.

1. Run `npm run build`.
2. Create the folder `<vault>/.obsidian/plugins/slatio-sync/`.
3. Copy `main.js`, `manifest.json` and `styles.css` (all in the repo root) into that folder.
4. In Obsidian, turn off Restricted mode. Then enable Slatio Sync under Community plugins.

## Pair with Slatio

1. In Slatio, open Devices and choose Pair a device.
2. Open the pairing link on the device, or paste it in Settings > Slatio Sync.
3. Type the code shown by Obsidian into Slatio next to the device.
4. Press Allow in Slatio.

When you open a pairing link for a vault that has never been paired and already holds more than three notes, Obsidian asks you to confirm before it contacts Slatio. The confirmation shows the note count and warns that both sets are merged into one vault if the Slatio vault already holds notes. The button then reads **Pair and merge**. Continue only if this is the vault you want to sync.

## Vault binding

Each Obsidian vault has a binding id (`ovid`). It is not a secret. The plugin never creates it: Slatio assigns it at the first pairing and the plugin stores the id it receives in its plugin data (`data.json`). It sends the id when you pair. Slatio then keeps one Obsidian vault per Slatio vault: a device whose binding belongs to another Slatio vault is refused, and so is an Obsidian vault paired into a Slatio vault that belongs to another one. The refusal shows a message; nothing is stored.

Remove pairing keeps the binding, so you can pair the same vault again. To let this Obsidian vault pair with a different Slatio vault, use **Forget…** under Settings, Advanced, Vault binding (shown when the vault is not paired), or run the command **Forget vault binding**. The next pairing decides the Slatio vault. To move a Slatio vault to another Obsidian vault, release its binding in Slatio first.

Plugin data that a file sync carries to other devices carries the binding too. That is harmless for the same vault. **Forget…** clears the binding only when no paired device is listed in the plugin data; otherwise the plugin says that the binding was kept. A copied vault folder copies its binding and that list. To pair the copy with a different Slatio vault, delete `data.json` in the copy's plugin folder and restart Obsidian first.

If Slatio refuses the Allow with a binding mismatch, the request stays open and this device keeps waiting. Deny the request in Slatio.

## Advanced

### Manual developer settings

Open Settings, then Slatio Sync.

- Plain fields: CouchDB URL, Database name, Username, Vault ID and Device name. This device's values are kept in device-local storage for the vault, not in `data.json`. After the device is paired (an unpaired or copied folder keeps what it had until it is paired), `data.json` keeps only the Vault ID, the binding ID, the log level and the device markers.
- The device ID that Slatio assigns at pairing is stored with them and written as each record's device field; the device name is for display only.
- Secrets: Password, Vault keys JSON and Authority public key. The plugin stores them only in Obsidian secret storage. It never writes them to `data.json`.
- Vault keys JSON is a non-empty JSON object. It maps key IDs to base64url keys of 32 bytes.
- Authority public key is a P-256 point in base64url. It is 65 bytes, uncompressed.
- Each secret is scoped to the Vault ID. An invalid value is rejected with a short error. The error never repeats the value.

## Trust check

The plugin checks the signed header and the checkpoint. It checks their parts and coverage as [FORMAT.md](../docs/FORMAT.md) section 8.1 describes.

If a check fails, the plugin raises an integrity alarm. While the alarm is set, the plugin blocks local deletes, local overwrites and remote writes. The alarm clears only after a later check passes.

A transient network or server error is not an alarm. The plugin retries it.

The latch starts alarmed until the first check passes. The checkpoint is read before the header, so a concurrent writer cannot cause a false alarm.

A latched alarm from a pull also stops pushes until a later full check passes.

A corrupt stored state value in device storage stops syncing instead of resetting your remembered trust values.

Damaged `records.json` or `sync-state.json` files are not an alarm. The plugin resets them (log event `store.reset`) and rebuilds them from the server. A note you deleted while the plugin was off can come back after a `sync-state.json` reset.

A refused login (401) during a pull means the device was removed in Slatio; pair it again. A 403 is reported as an access problem.

If a write this device sent stays out of the signed checkpoints for 15 minutes, the log shows `checkpoint.own-write-unlisted`.

## Pull

The pull engine brings remote changes into the vault. It works in these steps.

1. It follows the database changes.
2. It accepts only records that pass the format rules.
3. It runs the trust check. A failed check stops the pass.
4. It writes verified files to the vault.

The plugin follows renames. It writes the file at the new path, then moves the old file to the trash. If you edited the file locally, a rename from another device moves your file to the new name and merges there. This needs a newer record and a free new name. A rename that changes only letter case respells the file in place, also when the server sends it as a new record plus a delete.

Open editors of a note are saved before the plugin overwrites or trashes it, so unsaved typing counts as a local edit.

Synced deletes always go to the vault's `.trash` folder, whatever your Obsidian Deleted files setting says.

When a remote rewrite with the same content arrives for a file you deleted locally, your delete stays and is sent to the database.

The plugin records the key id of each synced file. A key change does not look like a local edit.

The pull never advances its sequence past a record that was not applied, held or reported. Held records are kept by id, and each pull asks for them again.

Held changes are kept and retried, not dropped. A change is held when you edited the file locally (a text change or the rename above is merged instead), when a name collides with another file, or when a rename is blocked. A remote file that meets a different, never synced local file at the same path takes the name; the local file becomes a conflict copy. A case-only rename is held unless the vault adapter can rename.

The pull result reports a retry state, so you can see which changes are still waiting.

A safety brake stops a pass that would overwrite or trash more than 20 files and more than 25% of the vault. A move-and-merge rename does not count, and neither does a re-read record with the same path and content. The large-change dialog then lets you choose. For this device's changes, **Send changes** applies them everywhere and **Restore from Slatio** puts back the server copy. For other devices' changes, **Apply changes** applies them here. **Not now** keeps your notes as they are. A restore that cannot finish stops sync with the reason until you choose **Give up restore** in settings.

Paths that could leave the vault are refused.

The pull engine runs when the long-poll on file records reports a change, on a 30 second fallback timer, and after you sync now.

## Push and sync

The plugin sends your edits to the database in two steps.

1. It uploads the file's chunks first.
2. It then writes the file record.

A conflict is not overwritten. The next pull merges it or keeps both versions.

Merged results are pushed right after the merge.

A push checks only the signed header, before and after it writes a note. If the active key changed in between, it sends the note again under the new key. A header-only check never clears an alarm. Only a full pull does.

An edit that could not be sent is retried with a growing delay, starting at 5 seconds and doubling up to 5 minutes. An item that still cannot be sent is shown as stuck in the Slatio Sync panel.

The plugin recognises its own writes by content, not by time. A change that matches the content it just wrote is ignored.

Files larger than 50 MB on mobile or 200 MB on desktop are skipped in both directions and counted in a notice. A skipped remote file is picked up again only when its record changes.

A delete writes a tombstone. It never removes the database document. Deleting a file and creating a new one at the same path works. The deleted record stays as a tombstone.

Pending edits are saved when the plugin unloads and re-queued at the next start.

Only the active key encrypts new data.

The database address must use https. The only exception is localhost, 127.0.0.1 and [::1], which may use http.

This device's identity and trust values are kept in device-local storage for the vault, and its per-file state (accepted records, sync state, pending deletes, merge bases) in IndexedDB database `slatio-sync-device`, keyed `<Obsidian app id>/<binding id>/<file>`. All vaults of one Obsidian app share that database, so the app id keeps each vault's state apart; without an app id sync stays off. State written by 0.8.0 and earlier is keyed by the binding id alone: the first load of an already paired install moves it to the new key in one transaction (if that fails, sync is off until a load succeeds), but only if this folder holds every file the old state tracks. If any is missing, the old state is left for the vault that has them and this vault starts empty: it compares with Slatio again, so a note deleted but not yet sent, or deleted while the plugin was off, comes back after this one upgrade. The decision is made once and recorded by a marker; a new pairing never takes old state, also not after a trust memory reset or Forget vault binding. Once the device is paired, none of it is in the vault folder or `data.json`, so a file sync does not carry it (an unpaired or copied folder keeps what it had until it is paired).

- A copied vault folder is not this device. Pairing writes a local marker into `data.json`; a folder whose marker is not listed there shows "This vault folder was copied from another device. Pair it again." and loads no identity. A 0.3.x folder with no markers shows "This vault needs to be paired again."
- Pairing a copy into an app that already holds keys for that vault is refused unless you turn on **Replace the stored keys** in the pairing confirmation, or use **Replace…** on the Stored keys row under Settings, Advanced (one time, for that vault).
- Reset trust memory (settings, with confirmation) deletes only the stored trust floor.

Known limits:
- Update the plugin on every device of a shared vault folder before pairing; a device still on 0.0.3x loses its login and local sync state when a 0.0.4x device pairs the folder.
- Restoring a whole-Mac backup restores device state too.
- Reinstalling Obsidian with its app data purged unpairs the device; pair it again.
- Storage eviction on iOS is not verified.
- Pairing does not seed the header floor; the bundle carries only the header generation.
- A stored trust floor above the server's needs Reset trust memory.
- Two Obsidian windows on one vault share these stores.
- The local storage API needs Obsidian 1.8.7 or later; the plugin's minimum is 1.13.0 (manifest `minAppVersion`).

The plugin pulls as soon as the long-poll reports a remote change, with a 30 second fallback timer. It shows counts only, in notices.

## Merging and conflicts

The plugin keeps a copy of the last synced text of each note as the merge base. The copy is stored in IndexedDB with the file's sync state, not in the vault folder. A note larger than 5 MB has no base, so its conflicts are saved as copies.

The merge base is checked against what was last synced. When it cannot be trusted, both versions are kept.

Deleting a note removes its merge base.

Edits in different places of a note merge automatically.

JSON and canvas files merge key by key.

Text merging is line based. It does not use diff-match-patch. The line-based merge is deterministic: edits on neighbouring lines merge, while edits to the same lines or two insertions at the same point conflict.

Files that start with a byte order mark keep it through merges.

If the same lines changed on both sides, the newer edit stays in the note. The other version is saved next to it as `Note (conflict, <device>, <date time>).md`.

A note edited on one device and deleted on another comes back.

Two new files at the same path keep both; the server's version keeps the name.

The panel and notices show counts only.

## Device status channel

With a valid Slatio marker (`sm:slatio`, signed by the pinned authority key), the plugin writes one small encrypted status document for this device and reads notices from Slatio. The status holds the state, the reason and counts only: no note paths, titles or content. Writes follow these rules: on a state change after 5 seconds, otherwise after a sync cycle every 300 seconds at most (every 30 seconds while files wait, up to 200 writes a day), and never while idle. It also reads the other devices' status documents to show how many files they still have to send. A manual vault, or one with no or a forged marker, writes nothing and shows nothing.

The **Messages** area of the panel (from Slatio) shows two kinds of notice with plugin-owned wording: an update available and a maintenance window. Each row has **Dismiss**, and a dismissed message never returns. Notices with a code the plugin does not list yet are never shown. Sync does not depend on the channel: its failures are logged and change nothing else.

## Requests and vault access

Requests time out after 30 seconds. A long-poll gets 10 seconds more than its server timeout.

A timeout counts as a network error. The plugin retries it and never raises an alarm.

The plugin reads and writes your vault through Obsidian's own API. Every path is checked first. Synced deletes go to the vault's `.trash` folder.

## Warning

Use only a test vault and a test database. Do not connect this build to a vault or a database that you need.

## Known limits

These are accepted risks of this pre-release build.

- A binary file you edit in the few milliseconds between the plugin reading it and writing it can be overwritten. Obsidian has no atomic compare-and-write for binary files. The same applies to a text file that starts with a byte order mark (BOM) and to a path Obsidian has no file object (`TFile`) for.
- A character typed in the same instant that a change from another device is written into the open note can be lost; the change itself is kept.
- A move made outside Obsidian is seen as a delete and a create. The file gets a new id.
- The startup scan reads a tracked file only when its mtime or size differs from the last sync. A same-size edit that keeps the mtime and size is missed. This can happen on FAT, exFAT or HFS+ (coarse 1 to 2 second times) and after tools that restore the modified time (`cp -p`, some backups).
- A pulled file has no recorded mtime and size, so the next start reads it once more.
- Which copy keeps the path in a conflict on a synced note is decided by file times (later modified time wins); device clocks are not synchronised.
- An extra record field (`x`) over 1 MiB is dropped from that write, with a warning (`file.drop.x`). The note still uploads, deletes or renames.
- Extension fields (`x`) of a record are stored in plaintext in the device's IndexedDB records, like paths, not in the vault folder.
- Audit S8 (open): the pairing floor keeps the checkpoint generation but not the header generation; fixing it needs a format library change.
- Startup scan guards: a remote delete needs a tracked file absent from two listings taken 1.5 s apart, no file or iCloud placeholder on disk, at most 10 synced files missing in that scan, and no brake (an empty vault folder, more than 10 missing, or more than 20 missing and more than 25% of tracked files). The push re-checks the disk and skips a delete that finds the file or its placeholder; a skipped delete is final, with no retry and no tombstone, and this also covers deletes replayed after a restart. While the brake or an unstable listing suppresses deletes and renames, an untracked copy of an absent note is held and counted, not uploaded. If tracked files exist but the device's stored records are missing, the scan first pulls them again; it is skipped only if that fails. Check the vault folder, then run Rescan vault now.
- A note emptied on disk is uploaded as an empty note, at runtime and at startup, like any other edit.
- Two notes whose names differ only in letter case: the one not yet synced is renamed to `<name> (case conflict <device>)` and both sync. Links are not rewritten, so a link by the shared name opens the note that kept the name. A folder renamed only in letter case keeps its old name on other devices.
- Accepted risk: links are not rewritten for a case-only name pair. On the device whose note was moved aside, a link to the second note opens the first; the second note stays reachable under its new name, and nothing is lost.
- A mass edit (more than 20 notes and more than 25% of synced notes differ) uploads nothing until you approve it with **Send changes** in the large-change dialog. Rescan vault now opens that dialog and lifts no brake or delete guard.
- If the last remaining file is deleted while the plugin is off, the delete is not sent, because an empty folder is treated as unmounted.
- Files that the scan finds over the size limit, with a refused path, unreadable, or at a path deleted on another device are skipped and counted, not sent. An orphaned old path left by a failed trash is never sent as a new note.
- The safety brake counts one pull pass at a time. A held change is not counted in that pass, and passes are not added up, so destructive changes released a few at a time can stay under the limit.
- The queue's memory of which group a name was last sent in is not kept across a quit. A delete made after that send is not held back after a restart.
- Key rotation is not available yet, so removing a device stops its database access but does not take back keys it already holds.
- Changes still queued when Obsidian quits are normally found again after the first successful pull, within the scan limits above, and then sent.
- If the device loses power while Slatio Sync writes a note, the note can be left incomplete; the full version from the other device is kept next to it as a conflict copy.
- If you delete a conflict copy right before a pull, it can come back.
- While a file of the same rename group (renames settled together) is stuck, a later delete of the old name waits until that file uploads.
- A note deleted at the same moment the vault key is rotated can stay on other devices; delete it there again.
- If Obsidian quits during a pull, a note not yet written can be treated as torn on the next pull: the other device's version takes the name and your newer text is kept in a conflict copy.
- During a key rotation, a note renamed for a letter-case conflict may stay under the old key until its next edit.
- A file created while a pull runs that differs only in letter case from an incoming note is handled as a content conflict (conflict copy).
- Test note: vault keys are looked up per call (no change planned); the `damageCiphertext` helper sits between imports in `test/trust.test.ts` (cosmetic, accepted).

## Format library

The plugin imports the format library by source path: `../packages/sync-format/src/index.js`. Build and test therefore need the full repository. The library is bundled into `main.js`.
